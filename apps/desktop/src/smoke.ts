import type { BrowserWindow } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function captureChat(win: BrowserWindow) {
  const wc = win.webContents;
  await wc.executeJavaScript('localStorage.setItem("botyard.apiBaseUrl", "http://localhost:8804")');
  await wc.loadURL("app://botyard/index.html#/chats");
  await wc.executeJavaScript(`(async () => {
    const response = await fetch("http://localhost:8804/api/health", {signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error("The smoke server is unavailable.");
    if (!(await window.botyardDesktop.version())) {
      throw new Error("The version bridge is unavailable.");
    }
    const events = await fetch("http://localhost:8804/api/events", { signal: AbortSignal.timeout(5000) });
    if (!events.ok || !events.headers.get("Content-Type")?.includes("text/event-stream")) {
      throw new Error("The server event stream is unavailable.");
    }
    await events.body.cancel();
    await document.fonts.ready;
  })()`);
  for (let i = 0; i < 100; i++) {
    await wc.executeJavaScript(`if (!location.hash.includes("/chats/")) {
      document.querySelector('nav[aria-label="Conversations"] a')?.click();
    }`);
    if (await wc.executeJavaScript('document.body.innerText.includes("No chats yet") || !!document.querySelector("textarea")')) {
      const out = path.resolve(import.meta.dirname, "../../../docs/screenshots/desktop-chat.png");
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, (await wc.capturePage()).toPNG());
      console.log(out);
      return;
    }
    await delay(100);
  }
  throw new Error("The conversation list did not finish loading.");
}
