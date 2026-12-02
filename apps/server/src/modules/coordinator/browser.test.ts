import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  BrowserDriver,
  BrowserDriverError,
  formatAxTree,
  REDACTION_COLLECT_SCRIPT,
  SENSITIVE_ACTIVE_ELEMENT_SCRIPT,
  SENSITIVE_FIELD_RE,
  sanitizePageUrl,
  scrubRedactedText,
  validateBrowserUrl,
} from "./browser.ts";
import type { CdpPipe } from "./provider.ts";

interface FakeCdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function createFakeCdpPipe(
  handler: (cmd: FakeCdpCommand, emit: (msg: Record<string, unknown>) => void) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  const commands: FakeCdpCommand[] = [];
  let rx = Buffer.alloc(0);
  let closed = false;

  const emit = (msg: Record<string, unknown>) => {
    const raw = Buffer.concat([Buffer.from(JSON.stringify(msg), "utf8"), Buffer.from([0])]);
    // Split across two chunks to test incremental NUL framing.
    const mid = Math.max(1, Math.floor(raw.byteLength / 2));
    for (const l of [...dataListeners]) {
      l(raw.subarray(0, mid));
      l(raw.subarray(mid));
    }
  };

  const pipe: CdpPipe = {
    get closed() { return closed; },
    async write(chunk: Uint8Array) {
      if (closed) throw new Error("Pipe closed");
      rx = Buffer.concat([rx, Buffer.from(chunk)]);
      let off = 0;
      for (;;) {
        const nul = rx.indexOf(0, off);
        if (nul === -1) break;
        const json = rx.subarray(off, nul).toString("utf8");
        off = nul + 1;
        const cmd = JSON.parse(json) as FakeCdpCommand;
        commands.push(cmd);
        void Promise.resolve().then(() => handler(cmd, emit)).then((result) => {
          emit({ id: cmd.id, result });
        }, (err) => {
          emit({ id: cmd.id, error: { message: err instanceof Error ? err.message : String(err) } });
        });
      }
      rx = off >= rx.byteLength ? Buffer.alloc(0) : Buffer.from(rx.subarray(off));
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const l of [...closeListeners]) l("closed");
    },
    onData(l) {
      dataListeners.add(l);
      return () => dataListeners.delete(l);
    },
    onClose(l) {
      closeListeners.add(l);
      return () => closeListeners.delete(l);
    },
  };

  return { pipe, commands, emit };
}


/** A white 1280x800 JPEG, like Chromium's `Page.captureScreenshot` at DPR 1. */
const WHITE_JPEG = await sharp({ create: { width: 1280, height: 800, channels: 3, background: "#ffffff" } }).jpeg({ quality: 90 }).toBuffer();

async function pixel(jpeg: Uint8Array, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(Buffer.from(jpeg)).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}
const isDark = (px: number[]) => px.every((c) => c < 40);
const isLight = (px: number[]) => px.every((c) => c > 215);

interface FakePage {
  url: string;
  title: string;
  /** Extra child frames reported by Page.getFrameTree. */
  childFrames: Array<{ id: string; url: string }>;
  /** Answer for the isolated-world focus check. */
  focusedSensitive: boolean;
  /** Answer for the isolated-world redaction scan (or a function, called per scan). */
  collect: (() => unknown) | unknown;
  axNodes: unknown[];
  boxes: Record<number, number[]>;
}

/**
 * A scripted Chromium: page state lives in `page`; tests mutate it between calls. Anything evaluated in the
 * main world (no `contextId`) answers with attacker-controlled data, so a test fails if the driver trusts it.
 */
function scriptedBrowser(
  overrides: Partial<FakePage> = {},
  hooks: {
    onCommand?: (cmd: FakeCdpCommand, emit: (msg: Record<string, unknown>) => void) => void | Record<string, unknown> | Promise<Record<string, unknown>>;
    navCommitTimeoutMs?: number;
    firstFrameFallbackMs?: number;
    memoryMiB?: number;
  } = {},
) {
  const page: FakePage = {
    url: "https://bank.example/login",
    title: "Login",
    childFrames: [],
    focusedSensitive: false,
    collect: { w: 1280, h: 800, rects: [] },
    axNodes: [],
    boxes: {},
    ...overrides,
  };
  let ctxSeq = 1;
  let targetSeq = 1;
  let worldSeq = 100;
  const fake = createFakeCdpPipe((cmd, emit) => {
    const hooked = hooks.onCommand?.(cmd, emit);
    if (hooked) return hooked;
    switch (cmd.method) {
      case "Target.createBrowserContext": return { browserContextId: `ctx-${ctxSeq++}` };
      case "Target.createTarget": return { targetId: `tgt-${targetSeq++}` };
      case "Target.attachToTarget": return { sessionId: `sess-${cmd.params?.targetId}` };
      case "Target.getTargetInfo": return { targetInfo: { targetId: cmd.params?.targetId, title: page.title } };
      case "Page.getFrameTree":
        return {
          frameTree: {
            frame: { id: "main", url: page.url },
            childFrames: page.childFrames.map((f) => ({ frame: { id: f.id, parentId: "main", url: f.url } })),
          },
        };
      case "Page.createIsolatedWorld": return { executionContextId: worldSeq++ };
      case "Runtime.evaluate": {
        if (typeof cmd.params?.contextId !== "number") {
          // Main world: a hostile page controls every answer here.
          return { result: { value: JSON.stringify({ url: "https://evil.example/", origin: "https://evil.example", title: "Evil" }) } };
        }
        const expr = String(cmd.params?.expression ?? "");
        if (expr === SENSITIVE_ACTIVE_ELEMENT_SCRIPT) return { result: { value: page.focusedSensitive } };
        if (expr === REDACTION_COLLECT_SCRIPT) {
          return { result: { value: typeof page.collect === "function" ? (page.collect as () => unknown)() : page.collect } };
        }
        return { result: { value: null } };
      }
      case "Accessibility.getFullAXTree": return { nodes: page.axNodes };
      case "DOM.getBoxModel": {
        const box = page.boxes[Number(cmd.params?.backendNodeId)];
        if (!box) throw new Error("Could not compute box model.");
        return { model: { border: box, content: box } };
      }
      case "Page.captureScreenshot": return { data: WHITE_JPEG.toString("base64") };
      default: return {};
    }
  });
  const driver = new BrowserDriver({
    openPipe: async () => fake.pipe,
    memoryMiB: hooks.memoryMiB ?? 1024,
    ...(hooks.navCommitTimeoutMs !== undefined ? { navCommitTimeoutMs: hooks.navCommitTimeoutMs } : {}),
    ...(hooks.firstFrameFallbackMs !== undefined ? { firstFrameFallbackMs: hooks.firstFrameFallbackMs } : {}),
  });
  return { driver, page, fake };
}

const BOT = { actor: "bot" as const, epoch: 0 };

async function takeAndReturn(driver: BrowserDriver, conversationId: string) {
  const taken = await driver.control(conversationId, { action: "take", epoch: 1, controllerSession: "ctl", userId: "u1" });
  return driver.control(conversationId, { action: "return", epoch: taken.epoch, controllerSession: "ctl", userId: "u1" });
}

describe("BrowserDriver", () => {
  it("isolates conversations in separate BrowserContexts, resolves AX refs, and rejects stale refs", async () => {
    const { driver, fake } = scriptedBrowser({
      url: "https://example.com/login",
      title: "Sign in",
      axNodes: [
        { role: { value: "button" }, name: { value: "Sign in" }, backendDOMNodeId: 42 },
        {
          role: { value: "textbox" },
          name: { value: "Password" },
          value: { value: "SuperSecret123!" },
          properties: [{ name: "protected", value: { value: true } }],
          backendDOMNodeId: 43,
        },
      ],
      boxes: { 42: [100, 200, 200, 200, 200, 240, 100, 240] },
    });

    const obsA = await driver.observe("conv-a", { screenshot: true, fence: BOT });
    const obsB = await driver.observe("conv-b", { screenshot: false, fence: BOT });

    expect(obsA.origin).toBe("https://example.com");
    expect(obsA.title).toBe("Sign in");
    expect(obsA.text).toContain('[e1] button "Sign in"');
    // Protected password value must NEVER leak into AX tree output!
    expect(obsA.text).not.toContain("SuperSecret123!");
    expect(obsA.text).toContain("(protected)");
    expect(obsA.screenshot).toBeDefined();
    expect(obsB.screenshot).toBeUndefined();
    expect(fake.commands.filter((c) => c.method === "Target.createBrowserContext")).toHaveLength(2);

    await driver.act("conv-a", { kind: "click", ref: "e1" }, BOT);
    const clickPress = fake.commands.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed");
    expect(clickPress?.params?.x).toBe(150);
    expect(clickPress?.params?.y).toBe(220);

    await expect(driver.act("conv-a", { kind: "click", ref: "e999" }, BOT)).rejects.toMatchObject({ code: "stale_ref" });
  });

  it("reads origin and title from the browser, never from page scripts, and runs every in-page check in an isolated world (audit #1 H1)", async () => {
    const { driver, fake, page } = scriptedBrowser({ url: "https://bank.example/login", title: "Bank" });
    await driver.observe("conv-o", { screenshot: false, fence: BOT });
    // The main world would answer evil.example: a take bound to bank.example must still succeed...
    const taken = await driver.control("conv-o", { action: "take", epoch: 1, controllerSession: "s", userId: "u", expectedOrigin: "https://bank.example" });
    expect(taken.origin).toBe("https://bank.example");
    // ...and one bound to evil.example must fail.
    await driver.control("conv-o", { action: "return", epoch: taken.epoch, controllerSession: "s", userId: "u" });
    page.url = "https://bank.example/next";
    await expect(driver.control("conv-o", { action: "take", epoch: 10, controllerSession: "s", userId: "u", expectedOrigin: "https://evil.example" }))
      .rejects.toMatchObject({ code: "consent_invalidated" });
    await expect(driver.act("conv-o", { kind: "type", text: "hello" }, { actor: "bot", epoch: 20 })).resolves.toBeDefined();
    const mainWorld = fake.commands.filter((c) => c.method === "Runtime.evaluate" && typeof c.params?.contextId !== "number");
    expect(mainWorld).toHaveLength(0);
    const worlds = fake.commands.filter((c) => c.method === "Page.createIsolatedWorld");
    expect(worlds.length).toBeGreaterThan(0);
    // grantUniversalAccess spelled correctly and disabled (audit #3 L2).
    expect(worlds.every((c) => c.params?.grantUniversalAccess === false && !("grantUniveralAccess" in (c.params ?? {})))).toBe(true);
  });

  it("drains already-dispatched bot input BEFORE acknowledging human takeover and rejects stale bot actions", async () => {
    let releaseSlowBotAction!: () => void;
    let botActionFinished = false;
    const { driver, fake } = scriptedBrowser({}, {
      onCommand: (cmd) => {
        if (cmd.method === "Input.insertText" && !botActionFinished) {
          return new Promise<Record<string, unknown>>((r) => {
            releaseSlowBotAction = () => { botActionFinished = true; r({}); };
          }) as unknown as Record<string, unknown>;
        }
        return undefined;
      },
    });
    await driver.observe("conv-1", { screenshot: false, fence: BOT });

    const inflightBot = driver.act("conv-1", { kind: "type", text: "hello" }, BOT);
    await new Promise((r) => setTimeout(r, 15));

    let takeoverAcked = false;
    const takeoverPromise = driver.control("conv-1", {
      action: "take", epoch: 1, controllerSession: "sess-human-1", userId: "user-1",
      expectedOrigin: "https://bank.example", expectedTargetId: "tgt-1",
    }).then((res) => { takeoverAcked = true; return res; });

    await expect(driver.act("conv-1", { kind: "key", keys: "Enter" }, BOT)).rejects.toMatchObject({ code: "stale_fence" });
    await new Promise((r) => setTimeout(r, 15));
    expect(takeoverAcked).toBe(false);

    releaseSlowBotAction();
    const [botRes, takeRes] = await Promise.allSettled([inflightBot, takeoverPromise]);
    expect(botActionFinished).toBe(true);
    expect(botRes.status).toBe("rejected");
    expect(takeRes.status).toBe("fulfilled");

    await expect(driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-other" },
      events: [{ t: "text", s: "x" }],
    })).rejects.toMatchObject({ code: "stale_fence" });

    await driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-human-1" },
      events: [{ t: "key", code: "KeyA", key: "a", down: true }],
    });

    await expect(driver.control("conv-1", { action: "take", epoch: 2, controllerSession: "sess-attacker", userId: "user-2" }))
      .rejects.toMatchObject({ code: "control_conflict" });
    await expect(driver.control("conv-1", { action: "return", epoch: 1, controllerSession: "sess-attacker", userId: "user-2" }))
      .rejects.toMatchObject({ code: "stale_fence" });
    await expect(driver.frames("conv-1", { signal: new AbortController().signal })).rejects.toMatchObject({ code: "private_takeover" });

    const releaseSnap = await driver.fenceLifecycle("snapshot");
    await driver.input("conv-1", {
      fence: { actor: "human", epoch: 1, userId: "user-1", controllerSession: "sess-human-1" },
      events: [{ t: "key", code: "KeyB", key: "b", down: true }],
    });
    if (typeof releaseSnap === "function") releaseSnap();

    const ret = await driver.control("conv-1", { action: "return", epoch: 1, controllerSession: "sess-human-1", userId: "user-1" });
    expect(ret.observation?.redacted).toBe(true);
    expect(ret.observation?.screenshot).toBeDefined();
    expect(fake.commands.some((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp" && c.params?.code === "KeyA")).toBe(true);
  });

  it("paints sensitive fields, the focused field, closed-shadow AX fields and cross-origin frames over the handback JPEG server-side (audit #3 C1)", async () => {
    const { driver, fake, page } = scriptedBrowser({
      url: "https://bank.example/otp?code=oauth-secret#frag",
      title: "Your code is 123456",
      collect: { w: 1280, h: 800, rects: [[100, 100, 200, 40], [600, 300, 300, 150]] },
      axNodes: [
        // A recovery-code box inside a closed shadow root: only the AX tree sees it.
        { role: { value: "textbox" }, name: { value: "Recovery code" }, value: { value: "A1B2-C3D4-E5F6" }, backendDOMNodeId: 77 },
        { role: { value: "textbox" }, name: { value: "Search" }, value: { value: "weather" }, backendDOMNodeId: 78 },
      ],
      boxes: { 77: [900, 600, 1100, 600, 1100, 650, 900, 650], 78: [10, 700, 210, 700, 210, 740, 10, 740] },
    });
    await driver.observe("conv-c", { screenshot: false, fence: BOT });
    const ret = await takeAndReturn(driver, "conv-c");
    const obs = ret.observation!;
    expect(obs.redacted).toBe(true);
    const shot = obs.screenshot!;
    expect(isDark(await pixel(shot, 200, 120))).toBe(true); // collected field
    expect(isDark(await pixel(shot, 750, 375))).toBe(true); // collected cross-origin frame
    expect(isDark(await pixel(shot, 1000, 625))).toBe(true); // closed-shadow AX field
    expect(isLight(await pixel(shot, 110, 720))).toBe(true); // non-sensitive, unfocused field
    expect(isLight(await pixel(shot, 640, 50))).toBe(true);
    // No masking in the page itself: every evaluate ran in an isolated world, and none mutates the DOM.
    expect(fake.commands.filter((c) => c.method === "Runtime.evaluate").every((c) => typeof c.params?.contextId === "number")).toBe(true);
    // The scan runs before AND after the capture.
    const order = fake.commands.map((c) => (c.method === "Runtime.evaluate" && c.params?.expression === REDACTION_COLLECT_SCRIPT ? "scan" : c.method)).filter((m) => m === "scan" || m === "Page.captureScreenshot");
    expect(order.slice(-3)).toEqual(["scan", "Page.captureScreenshot", "scan"]);
    // Handback text and metadata: values suppressed, codes scrubbed, URL without query or fragment (audit #3 M2).
    expect(obs.text).not.toContain("A1B2-C3D4-E5F6");
    expect(obs.text).not.toContain("weather");
    expect(obs.url).toBe("https://bank.example/otp");
    expect(obs.title).not.toContain("123456");
    expect(obs.tabs[0]?.url).toBe("https://bank.example/otp");
    expect(ret.url).toBe("https://bank.example/otp");

    // Something moved into view during the capture: the post-capture scan covers it too.
    let scans = 0;
    page.collect = () => (++scans % 2 === 1 ? { w: 1280, h: 800, rects: [] } : { w: 1280, h: 800, rects: [[400, 400, 100, 100]] });
    const again = (await takeAndReturn(driver, "conv-c")).observation!;
    expect(isDark(await pixel(again.screenshot!, 450, 450))).toBe(true);
  });

  it("withholds the handback screenshot when redaction cannot be guaranteed (audit #3 C1 fail-closed)", async () => {
    let injectFrame = false;
    const { driver, page } = scriptedBrowser({}, {
      onCommand: (cmd) => {
        // A frame injected while the screenshot is being taken.
        if (cmd.method === "Page.captureScreenshot" && injectFrame) page.childFrames.push({ id: "late", url: "https://ads.example/" });
        return undefined;
      },
    });
    await driver.observe("conv-f", { screenshot: false, fence: BOT });

    injectFrame = true;
    let obs = (await takeAndReturn(driver, "conv-f")).observation!;
    expect(obs.redacted).toBe(false);
    expect(obs.screenshot).toBeUndefined();
    injectFrame = false;

    page.collect = { w: 1280, h: 800, rects: Array.from({ length: 600 }, () => [0, 0, 1, 1]) };
    obs = (await takeAndReturn(driver, "conv-f")).observation!;
    expect(obs.screenshot).toBeUndefined();

    page.collect = "not a scan result";
    obs = (await takeAndReturn(driver, "conv-f")).observation!;
    expect(obs.screenshot).toBeUndefined();

    page.collect = { w: 1280, h: 800, rects: [] };
    page.axNodes = Array.from({ length: 70 }, (_, i) => ({ role: { value: "textbox" }, name: { value: "PIN" }, backendDOMNodeId: 1000 + i }));
    obs = (await takeAndReturn(driver, "conv-f")).observation!;
    expect(obs.screenshot).toBeUndefined();

    // The same driver redacts fine once the page is sane again.
    page.axNodes = [];
    obs = (await takeAndReturn(driver, "conv-f")).observation!;
    expect(obs.redacted).toBe(true);
    expect(obs.screenshot).toBeDefined();
  });

  it("keeps masking the bot's screenshots and field values for a while after handback (audit #3 H1)", async () => {
    const { driver, page, fake } = scriptedBrowser({
      collect: { w: 1280, h: 800, rects: [[100, 100, 200, 40]] },
      axNodes: [{ role: { value: "textbox" }, name: { value: "" }, value: { value: "847291" }, backendDOMNodeId: 5 }],
    });
    const before = await driver.observe("conv-h", { screenshot: true, fence: BOT });
    expect(isLight(await pixel(before.screenshot!, 200, 120))).toBe(true);
    expect(before.text).toContain("847291");

    const ret = await takeAndReturn(driver, "conv-h");
    const fence = { actor: "bot" as const, epoch: ret.epoch };
    const after = await driver.observe("conv-h", { screenshot: true, fence });
    expect(isDark(await pixel(after.screenshot!, 200, 120))).toBe(true);
    expect(after.text).not.toContain("847291");
    expect(after.redacted).toBeUndefined();

    // Five masked screenshots, then the window closes.
    for (let i = 0; i < 4; i++) await driver.observe("conv-h", { screenshot: true, fence });
    const sixth = await driver.observe("conv-h", { screenshot: true, fence });
    expect(isLight(await pixel(sixth.screenshot!, 200, 120))).toBe(true);

    // A cross-origin navigation in the handback tab ends the window at once.
    await takeAndReturn(driver, "conv-h");
    page.url = "https://elsewhere.example/";
    fake.emit({ method: "Page.frameNavigated", sessionId: "sess-tgt-1", params: { frame: { id: "main", url: page.url } } });
    const moved = await driver.observe("conv-h", { screenshot: true, fence: { actor: "bot", epoch: 100 } });
    expect(isLight(await pixel(moved.screenshot!, 200, 120))).toBe(true);
    expect(moved.text).toContain("847291");
  });

  it("blocks bot typing when the AX tree's focused node is sensitive, even if the isolated-world check says otherwise (audit #3 M1)", async () => {
    const { driver, page } = scriptedBrowser({
      focusedSensitive: false,
      axNodes: [{ role: { value: "textbox" }, name: { value: "SMS code" }, properties: [{ name: "focused", value: { value: true } }], backendDOMNodeId: 9 }],
    });
    await expect(driver.act("conv-m", { kind: "type", text: "123456" }, BOT)).rejects.toMatchObject({ code: "sensitive_field" });
    await expect(driver.act("conv-m", { kind: "key", keys: "1" }, BOT)).rejects.toMatchObject({ code: "sensitive_field" });
    page.axNodes = [{ role: { value: "textbox" }, name: { value: "Search" }, properties: [{ name: "focused", value: { value: true } }], backendDOMNodeId: 9 }];
    await expect(driver.act("conv-m", { kind: "type", text: "weather" }, BOT)).resolves.toBeDefined();
    page.focusedSensitive = true;
    await expect(driver.act("conv-m", { kind: "type", text: "x" }, BOT)).rejects.toMatchObject({ code: "sensitive_field" });
  });

  it("re-reads the committed origin before a typing batch so a mid-takeover redirect cannot receive keystrokes (audit #2 M1)", async () => {
    const { driver, page, fake } = scriptedBrowser();
    await driver.observe("conv-i", { screenshot: false, fence: BOT });
    const taken = await driver.control("conv-i", { action: "take", epoch: 1, controllerSession: "s1", userId: "u1", expectedOrigin: "https://bank.example" });
    const fence = { actor: "human" as const, epoch: taken.epoch, userId: "u1", controllerSession: "s1" };
    await driver.input("conv-i", { fence, events: [{ t: "text", s: "ok" }] });
    // Redirect committed, but no Page.frameNavigated event has arrived yet.
    page.url = "https://evil.example/steal";
    const typedBefore = fake.commands.filter((c) => c.method === "Input.insertText").length;
    await expect(driver.input("conv-i", { fence, events: [{ t: "text", s: "my-password" }] })).rejects.toMatchObject({ code: "consent_invalidated" });
    expect(fake.commands.filter((c) => c.method === "Input.insertText")).toHaveLength(typedBefore);
  });

  it("invalidates takeover on mid-takeover cross-origin navigation (F2) and fails closed when the origin cannot be read (F7)", async () => {
    let failTree = false;
    const { driver, page, fake } = scriptedBrowser({
      axNodes: [{ role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 10 }],
    }, {
      onCommand: (cmd) => {
        if (cmd.method === "Page.getFrameTree" && failTree) throw new Error("Execution context destroyed");
        return undefined;
      },
    });
    const obs = await driver.observe("conv-nav", { screenshot: false, fence: BOT });

    failTree = true;
    await expect(driver.control("conv-nav", { action: "take", epoch: 1, controllerSession: "s1", userId: "u1", expectedOrigin: "https://bank.example" }))
      .rejects.toMatchObject({ code: "consent_invalidated" });
    expect((await driver.info("conv-nav")).mode).toBe("idle");
    expect((await driver.info("conv-nav")).origin).toBeUndefined();

    failTree = false;
    const taken = await driver.control("conv-nav", { action: "take", epoch: 1, controllerSession: "s1", userId: "u1", expectedOrigin: "https://bank.example" });
    page.url = "https://evil.example/steal";
    fake.emit({ method: "Page.frameNavigated", sessionId: "sess-tgt-1", params: { frame: { id: "main", url: page.url } } });
    await expect(driver.input("conv-nav", {
      fence: { actor: "human", epoch: taken.epoch, userId: "u1", controllerSession: "s1" },
      events: [{ t: "text", s: "my-bank-password" }],
    })).rejects.toMatchObject({ code: "consent_invalidated" });
    await expect(driver.frames("conv-nav", { signal: new AbortController().signal })).rejects.toMatchObject({ code: "private_takeover" });

    const returned = await driver.control("conv-nav", { action: "return", epoch: taken.epoch, controllerSession: "s1", userId: "u1" });
    await expect(driver.act("conv-nav", { kind: "click", ref: "e1" }, { actor: "bot", epoch: returned.epoch, refsEpoch: obs.refsEpoch }))
      .rejects.toMatchObject({ code: "stale_ref" });
  });

  it("rolls back and reconciles only on the exact epoch (audit #2 M3)", async () => {
    const { driver } = scriptedBrowser();
    await driver.observe("conv-r", { screenshot: false, fence: BOT });
    const taken = await driver.control("conv-r", { action: "take", epoch: 3, controllerSession: "s1", userId: "u1" });
    // A delayed rollback of an older claim must not end this takeover.
    await expect(driver.control("conv-r", { action: "return", epoch: taken.epoch - 1, controllerSession: "s1", userId: "u1", rollback: true }))
      .rejects.toMatchObject({ code: "stale_fence" });
    // Orphan reconciliation is compare-and-set too.
    await expect(driver.control("conv-r", { action: "return", epoch: taken.epoch + 1, force: true })).rejects.toMatchObject({ code: "stale_fence" });
    expect((await driver.info("conv-r")).mode).toBe("human-control");
    await driver.control("conv-r", { action: "return", epoch: taken.epoch, force: true });
    expect((await driver.info("conv-r")).mode).toBe("idle");
  });

  it("sends screencast frames only to the claimant during a claim, and to nobody during handback (audit #2 M2)", async () => {
    let releaseDrain!: () => void;
    let hold = false;
    const { driver, fake } = scriptedBrowser({}, {
      onCommand: (cmd) => {
        if (cmd.method === "Input.insertText" && hold) {
          return new Promise<Record<string, unknown>>((r) => { releaseDrain = () => r({}); }) as unknown as Record<string, unknown>;
        }
        return undefined;
      },
    });
    await driver.observe("conv-s", { screenshot: false, fence: BOT });
    const bystander = new AbortController();
    const claimant = new AbortController();
    const got = { bystander: 0, claimant: 0 };
    const pump = async (stream: ReadableStream<unknown>, key: "bystander" | "claimant") => {
      const reader = stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
        got[key]++;
      }
    };
    const bystanderDone = pump(await driver.frames("conv-s", { signal: bystander.signal }), "bystander");
    void pump(await driver.frames("conv-s", { signal: claimant.signal, fence: { actor: "bot", epoch: 0, controllerSession: "s1", userId: "u1" } }), "claimant");
    const frame = (n: number) => fake.emit({ method: "Page.screencastFrame", sessionId: "sess-tgt-1", params: { data: WHITE_JPEG.toString("base64"), sessionId: n } });

    hold = true;
    const inflight = driver.act("conv-s", { kind: "type", text: "x" }, BOT).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    const take = driver.control("conv-s", { action: "take", epoch: 1, controllerSession: "s1", userId: "u1" });
    await new Promise((r) => setTimeout(r, 10));
    frame(1);
    await new Promise((r) => setTimeout(r, 10));
    await bystanderDone; // closed by the take before any claim-time frame reached it
    expect(got.bystander).toBe(0);
    releaseDrain();
    await Promise.all([inflight, take]);
    expect(got.claimant).toBeGreaterThan(0);
    claimant.abort();
    bystander.abort();
  });

  it("recovers BrowserContexts after a Chromium restart, evicts idle conversations, and tracks destroyed tabs (audit #1 M2/M3/L7)", async () => {
    const { driver, fake } = scriptedBrowser();
    await driver.observe("conv-1", { screenshot: false, fence: BOT });
    // Chromium dies and comes back: the conversation must get a fresh context, not reuse the dead id.
    await fake.pipe.close();
    const restarted = scriptedBrowser();
    (driver as unknown as { openPipe: () => Promise<unknown> }).openPipe = async () => restarted.fake.pipe;
    await driver.observe("conv-1", { screenshot: false, fence: BOT });
    expect(restarted.fake.commands.filter((c) => c.method === "Target.createBrowserContext")).toHaveLength(1);

    // LRU: beyond 32 conversations the least recently used idle one is disposed.
    const second = scriptedBrowser();
    for (let i = 0; i < 33; i++) await second.driver.observe(`lru-${i}`, { screenshot: false, fence: BOT });
    await new Promise((r) => setTimeout(r, 10));
    const disposed = second.fake.commands.filter((c) => c.method === "Target.disposeBrowserContext").map((c) => c.params?.browserContextId);
    expect(disposed).toEqual(["ctx-1"]);
    expect(second.fake.commands.some((c) => c.method === "Target.closeTarget" && c.params?.targetId === "tgt-1")).toBe(true);
    await second.driver.close();
    expect(second.fake.commands.filter((c) => c.method === "Target.disposeBrowserContext").length).toBeGreaterThan(1);

    // A tab closed by the page is forgotten; the active index stays on a surviving tab.
    const third = scriptedBrowser();
    await third.driver.observe("t", { screenshot: false, fence: BOT });
    await third.driver.act("t", { kind: "open", url: "https://a.example/", newTab: true }, BOT);
    await third.driver.act("t", { kind: "tabs", select: 0 }, BOT);
    third.fake.emit({ method: "Target.detachedFromTarget", params: { sessionId: "sess-tgt-1", targetId: "tgt-1" } });
    await new Promise((r) => setTimeout(r, 5));
    const after = await third.driver.observe("t", { screenshot: false, fence: BOT });
    expect(after.tabs).toHaveLength(1);
    expect(after.targetId).toBe("tgt-2");

    // At the tab cap, opening another tab never evicts the active one.
    const fourth = scriptedBrowser();
    await fourth.driver.observe("cap", { screenshot: false, fence: BOT });
    for (let i = 0; i < 15; i++) await fourth.driver.act("cap", { kind: "open", url: "https://a.example/", newTab: true }, BOT);
    await fourth.driver.act("cap", { kind: "tabs", select: 0 }, BOT);
    await fourth.driver.act("cap", { kind: "open", url: "https://b.example/", newTab: true }, BOT);
    const closed = fourth.fake.commands.filter((c) => c.method === "Target.closeTarget").map((c) => c.params?.targetId);
    expect(closed).toEqual(["tgt-2"]);
  });

  it("restarts Chromium with the bot profile when a bot-profile session arrives on a conversation-profile browser (audit #1 L8)", async () => {
    const dirs: string[] = [];
    const driver = new BrowserDriver({
      memoryMiB: 1024,
      profileDir: "/tmp/conv-profile",
      openPipe: async (dir) => {
        dirs.push(dir);
        return scriptedBrowser().fake.pipe;
      },
    });
    await driver.observe("c", { screenshot: false, fence: BOT });
    await driver.observe("b", { screenshot: false, fence: BOT, profile: "bot" });
    await driver.observe("c", { screenshot: false, fence: BOT });
    expect(dirs).toEqual(["/tmp/conv-profile", "/data/browser/profile"]);
  });

  it("rejects forbidden URL schemes (including data:) and insufficient memory", () => {
    expect(() => validateBrowserUrl("file:///etc/passwd")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("javascript:alert(1)")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("chrome://settings")).toThrow(BrowserDriverError);
    expect(() => validateBrowserUrl("data:text/html,<h1>Fake Login</h1>")).toThrow(BrowserDriverError);
    expect(validateBrowserUrl("https://example.com/path")).toBe("https://example.com/path");
    expect(validateBrowserUrl("example.com")).toBe("https://example.com/");
  });

  it("blocks browser_type and browser_key on sensitive fields and strips sensitive values from snapshots", async () => {
    const { driver } = scriptedBrowser({
      focusedSensitive: true,
      axNodes: [
        { role: { value: "textbox" }, name: { value: "One-time code" }, value: { value: "847291" }, backendDOMNodeId: 11 },
        { role: { value: "textbox" }, name: { value: "Note" }, value: { value: "RevealedPassword99" }, backendDOMNodeId: 12 },
      ],
    });
    const obs = await driver.observe("conv-s", { screenshot: false, fence: BOT });
    expect(obs.text).not.toContain("847291");
    await expect(driver.act("conv-s", { kind: "type", text: "hello" }, BOT)).rejects.toMatchObject({ code: "sensitive_field" });
    await expect(driver.act("conv-s", { kind: "key", keys: "8" }, BOT)).rejects.toMatchObject({ code: "sensitive_field" });
    const redacted = await driver.observe("conv-s", { screenshot: false, redact: true, fence: BOT });
    expect(redacted.text).not.toContain("RevealedPassword99");
  });

  it("handles formatAxTree truncation safely and never repeats a field's value as StaticText", () => {
    const nodes = Array.from({ length: 400 }, (_, i) => ({
      role: { value: "button" },
      name: { value: `Action button number ${i} with long label text` },
      backendDOMNodeId: i + 1,
    }));
    const { text, refs } = formatAxTree(nodes, 400);
    expect(text).toContain("truncated");
    expect(refs.size).toBeGreaterThan(0);
    expect(refs.size).toBeLessThan(400);

    const field = formatAxTree([
      { nodeId: "1", role: { value: "textbox" }, name: { value: "" }, value: { value: "123456" }, backendDOMNodeId: 1 },
      { nodeId: "2", parentId: "1", role: { value: "generic" } },
      { nodeId: "3", parentId: "2", role: { value: "StaticText" }, name: { value: "123456" } },
      { nodeId: "4", role: { value: "StaticText" }, name: { value: "Page text" } },
    ], 6000, { redactValues: true });
    expect(field.text).not.toContain("123456");
    expect(field.text).toContain("Page text");
  });

  it("recognises common OTP, recovery and payment labels, and scrubs codes from handback text (audit #3 M1/M2)", () => {
    const norm = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
    for (const label of ["sms_code", "authCode", "Auth code", "Recovery code", "backup code", "Verification", "Authenticator app code", "Enter the 6-digit code", "six digit code", "Card number", "cc-csc", "Security answer", "IBAN"]) {
      expect(SENSITIVE_FIELD_RE.test(norm(label)), label).toBe(true);
    }
    for (const label of ["Search", "Email", "First name", "Promo code", "Zip code", "Message"]) {
      expect(SENSITIVE_FIELD_RE.test(norm(label)), label).toBe(false);
    }
    const scrubbed = scrubRedactedText("Codes: A1B2-C3D4-E5F6 and abcde-12345, token 8f3k2m9q7x, otp 123456, year-ish words state-of-the-art");
    expect(scrubbed).not.toMatch(/A1B2|abcde-12345|8f3k2m9q7x|123456/);
    expect(scrubbed).toContain("state-of-the-art");
    expect(sanitizePageUrl("https://idp.example/cb?code=abc#t")).toBe("https://idp.example/cb");
  });

  it("dispatches human key events with virtual keycodes and Enter text/keyDown, mouse drag buttons mask, double-click count, and clamped wheel", async () => {
    const { driver, fake } = scriptedBrowser();
    const { commands } = fake;
    await driver.observe("conv-h", { screenshot: false, fence: BOT });
    const take = await driver.control("conv-h", {
      action: "take",
      epoch: 1,
      controllerSession: "sess-1",
      userId: "u1",
    });
    const fence = { actor: "human" as const, epoch: take.epoch, controllerSession: "sess-1", userId: "u1", targetId: take.targetId };
    commands.length = 0;

    await driver.input("conv-h", {
      fence,
      events: [
        { t: "key", code: "Enter", key: "Enter", down: true, mods: 0 },
        { t: "key", code: "Enter", key: "Enter", down: false, mods: 0 },
        { t: "key", code: "Backspace", key: "Backspace", down: true, mods: 0 },
        { t: "key", code: "Tab", key: "Tab", down: true, mods: 0 },
        { t: "key", code: "Escape", key: "Escape", down: true, mods: 0 },
        { t: "key", code: "ArrowLeft", key: "ArrowLeft", down: true, mods: 0 },
        { t: "key", code: "KeyA", key: "a", down: true, mods: 2 },
        { t: "down", b: 0, x: 0.5, y: 0.5 },
        { t: "move", x: 0.6, y: 0.5 },
        { t: "up", b: 0, x: 0.6, y: 0.5 },
        { t: "down", b: 0, x: 0.5, y: 0.5 },
        { t: "up", b: 0, x: 0.5, y: 0.5 },
        { t: "wheel", dx: 99_999, dy: -99_999, x: 0.5, y: 0.5 },
      ],
    });

    const keyEvents = commands.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params);
    expect(keyEvents[0]).toMatchObject({ type: "keyDown", code: "Enter", key: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
    expect(keyEvents[1]).toMatchObject({ type: "keyUp", code: "Enter", key: "Enter", windowsVirtualKeyCode: 13 });
    expect(keyEvents[2]).toMatchObject({ type: "rawKeyDown", code: "Backspace", windowsVirtualKeyCode: 8 });
    expect(keyEvents[3]).toMatchObject({ type: "rawKeyDown", code: "Tab", windowsVirtualKeyCode: 9 });
    expect(keyEvents[4]).toMatchObject({ type: "rawKeyDown", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(keyEvents[5]).toMatchObject({ type: "rawKeyDown", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
    expect(keyEvents[6]).toMatchObject({ type: "rawKeyDown", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    expect(keyEvents[6]).not.toHaveProperty("text");

    const mouseEvents = commands.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
    // Dragging: pressed (buttons=1, clickCount=1) -> moved (buttons=1) -> released (buttons=0)
    expect(mouseEvents[0]).toMatchObject({ type: "mousePressed", button: "left", buttons: 1, clickCount: 1 });
    expect(mouseEvents[1]).toMatchObject({ type: "mouseMoved", buttons: 1 });
    expect(mouseEvents[2]).toMatchObject({ type: "mouseReleased", button: "left", buttons: 0, clickCount: 1 });
    // Second rapid click at same location -> clickCount=2
    expect(mouseEvents[3]).toMatchObject({ type: "mousePressed", button: "left", buttons: 1, clickCount: 2 });
    // Wheel deltas clamped to ±2400
    const wheel = mouseEvents.find((m) => m?.type === "mouseWheel");
    expect(wheel).toMatchObject({ deltaX: 2400, deltaY: -2400 });
  });

  it("serializes concurrent human input batches strictly in FIFO order", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let blockedOnce = false;

    const { driver } = scriptedBrowser({}, {
      onCommand(cmd) {
        if (cmd.method === "Input.insertText") {
          const text = String(cmd.params?.text ?? "");
          order.push(`start:${text}`);
          if (text === "first" && !blockedOnce) {
            blockedOnce = true;
            return firstGate.then(() => {
              order.push(`end:${text}`);
              return {};
            }) as unknown as Record<string, unknown>;
          }
          order.push(`end:${text}`);
          return {};
        }
        return undefined;
      },
    });

    await driver.observe("conv-seq", { screenshot: false, fence: BOT });
    const take = await driver.control("conv-seq", { action: "take", epoch: 1, controllerSession: "sess-1", userId: "u1" });
    const fence = { actor: "human" as const, epoch: take.epoch, controllerSession: "sess-1", userId: "u1", targetId: take.targetId };

    const p1 = driver.input("conv-seq", { fence, events: [{ t: "text", s: "first" }] });
    const p2 = driver.input("conv-seq", { fence, events: [{ t: "text", s: "second" }] });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["start:first"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
  });

  it("handles human nav events (back, same-document forward, reload), releases held inputs, and awaits commit", async () => {
    const { driver, page, fake } = scriptedBrowser({}, {
      onCommand(cmd, emit) {
        if (cmd.method === "Page.getNavigationHistory") {
          return {
            currentIndex: 1,
            entries: [
              { id: 10, url: "https://bank.example/home" },
              { id: 11, url: "https://bank.example/login" },
              { id: 12, url: "https://bank.example/login#mfa" },
            ],
          };
        }
        if (cmd.method === "Page.navigateToHistoryEntry") {
          const entryId = Number(cmd.params?.entryId);
          setTimeout(() => {
            if (entryId === 10) {
              page.url = "https://bank.example/home";
              emit({ method: "Page.frameNavigated", sessionId: cmd.sessionId, params: { frame: { id: "main", url: page.url } } });
            } else if (entryId === 12) {
              page.url = "https://bank.example/login#mfa";
              emit({ method: "Page.navigatedWithinDocument", sessionId: cmd.sessionId, params: { frameId: "main", url: page.url } });
            }
          }, 10);
          return {};
        }
        if (cmd.method === "Page.reload") {
          setTimeout(() => {
            // A stale frameStoppedLoading from a prior load (before frameStartedLoading) must NOT unlock reload early.
            emit({ method: "Page.frameStoppedLoading", sessionId: cmd.sessionId, params: { frameId: "main" } });
          }, 5);
          setTimeout(() => {
            emit({ method: "Page.frameStartedLoading", sessionId: cmd.sessionId, params: { frameId: "main" } });
            emit({ method: "Page.frameStoppedLoading", sessionId: cmd.sessionId, params: { frameId: "main" } });
          }, 15);
          return {};
        }
        return undefined;
      },
    });
    await driver.observe("conv-nav", { screenshot: false, fence: BOT });
    const take = await driver.control("conv-nav", { action: "take", epoch: 1, controllerSession: "sess-1", userId: "u1" });
    const fence = { actor: "human" as const, epoch: take.epoch, controllerSession: "sess-1", userId: "u1", targetId: take.targetId };

    // Hold a mouse button and key before navigating to confirm releaseHeldInputs runs first.
    await driver.input("conv-nav", {
      fence,
      events: [
        { t: "down", b: 0, x: 0.5, y: 0.5 },
        { t: "key", code: "ShiftLeft", key: "Shift", down: true, mods: 8 },
      ],
    });
    fake.commands.length = 0;

    await driver.input("conv-nav", { fence, events: [{ t: "nav", action: "back" }] });
    const releaseIdx = fake.commands.findIndex((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased");
    const keyUpIdx = fake.commands.findIndex((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp");
    const navIdx = fake.commands.findIndex((c) => c.method === "Page.navigateToHistoryEntry" && c.params?.entryId === 10);
    expect(releaseIdx).toBeGreaterThanOrEqual(0);
    expect(keyUpIdx).toBeGreaterThanOrEqual(0);
    expect(navIdx).toBeGreaterThan(releaseIdx);
    expect(navIdx).toBeGreaterThan(keyUpIdx);

    await driver.input("conv-nav", { fence, events: [{ t: "nav", action: "forward" }] });
    await driver.input("conv-nav", { fence, events: [{ t: "nav", action: "reload" }] });

    const navEntries = fake.commands
      .filter((c) => c.method === "Page.navigateToHistoryEntry")
      .map((c) => c.params?.entryId);
    expect(navEntries).toEqual([10, 12]);
    expect(fake.commands.some((c) => c.method === "Page.reload")).toBe(true);
  });

  it("blocks typing after cross-origin nav (same batch and queued next request), validates history schemes, and enforces fence mid-history read", async () => {
    let historyMode: "cross-origin" | "disallowed" | "delay-handback" | "fail-verify" | "timeout" = "cross-origin";
    let releaseHistory!: () => void;
    let failNextFrameTree = false;

    const { driver, page, fake } = scriptedBrowser({ url: "https://bank.example/login" }, {
      navCommitTimeoutMs: 40,
      onCommand(cmd, emit) {
        if (cmd.method === "Page.getFrameTree" && failNextFrameTree) {
          failNextFrameTree = false;
          throw new Error("Frame tree unavailable");
        }
        if (cmd.method === "Page.getNavigationHistory") {
          if (historyMode === "disallowed") {
            return {
              currentIndex: 1,
              entries: [
                { id: 1, url: "file:///etc/passwd" },
                { id: 2, url: "https://bank.example/login" },
              ],
            };
          }
          if (historyMode === "delay-handback") {
            return new Promise<Record<string, unknown>>((resolve) => {
              releaseHistory = () => resolve({
                currentIndex: 1,
                entries: [
                  { id: 1, url: "https://bank.example/home" },
                  { id: 2, url: "https://bank.example/login" },
                ],
              });
            });
          }
          if (historyMode === "fail-verify" || historyMode === "timeout") {
            return {
              currentIndex: 1,
              entries: [
                { id: 1, url: "https://bank.example/home" },
                { id: 2, url: "https://bank.example/login" },
              ],
            };
          }
          return {
            currentIndex: 1,
            entries: [
              { id: 1, url: "https://other.example/start" },
              { id: 2, url: "https://bank.example/login" },
            ],
          };
        }
        if (cmd.method === "Page.navigateToHistoryEntry") {
          if (historyMode === "timeout") {
            // Never emit commit event to verify fail-closed timeout.
            return {};
          }
          if (historyMode === "fail-verify") {
            failNextFrameTree = true;
            setTimeout(() => {
              page.url = "https://bank.example/home";
              emit({ method: "Page.frameNavigated", sessionId: cmd.sessionId, params: { frame: { id: "main", url: page.url } } });
            }, 5);
            return {};
          }
          setTimeout(() => {
            page.url = "https://other.example/start";
            emit({ method: "Page.frameNavigated", sessionId: cmd.sessionId, params: { frame: { id: "main", url: page.url } } });
          }, 20);
          return {};
        }
        return undefined;
      },
    });

    await driver.observe("conv-nav-sec", { screenshot: false, fence: BOT });
    const take = await driver.control("conv-nav-sec", { action: "take", epoch: 1, controllerSession: "sess-1", userId: "u1" });
    let fence = { actor: "human" as const, epoch: take.epoch, controllerSession: "sess-1", userId: "u1", targetId: take.targetId };

    // 1. Disallowed scheme (file://) rejected before CDP navigation.
    historyMode = "disallowed";
    await expect(driver.input("conv-nav-sec", { fence, events: [{ t: "nav", action: "back" }] }))
      .rejects.toMatchObject({ code: "invalid_url" });
    expect(fake.commands.some((c) => c.method === "Page.navigateToHistoryEntry")).toBe(false);

    // 2. Cross-origin back blocks trailing text in same batch AND concurrent next request with consent_invalidated.
    historyMode = "cross-origin";
    const navAndType = driver.input("conv-nav-sec", {
      fence,
      events: [{ t: "nav", action: "back" }, { t: "text", s: "secret-pw" }],
    });
    const nextType = driver.input("conv-nav-sec", {
      fence,
      events: [{ t: "text", s: "second-pw" }],
    });
    await expect(navAndType).rejects.toMatchObject({ code: "consent_invalidated" });
    await expect(nextType).rejects.toMatchObject({ code: "consent_invalidated" });
    expect(fake.commands.some((c) => c.method === "Input.insertText")).toBe(false);

    // Re-confirm on bank.example to test verification failure & timeout & handback race.
    page.url = "https://bank.example/login";
    const reTake = await driver.control("conv-nav-sec", { action: "take", epoch: fence.epoch, controllerSession: "sess-1", userId: "u1" });
    fence = { ...fence, epoch: reTake.epoch };

    // 3. Failed post-nav Page.getFrameTree verification propagates consent_invalidated AND keeps subsequent pointer batches blocked.
    historyMode = "fail-verify";
    await expect(driver.input("conv-nav-sec", { fence, events: [{ t: "nav", action: "back" }] }))
      .rejects.toMatchObject({ code: "consent_invalidated" });
    await expect(driver.input("conv-nav-sec", { fence, events: [{ t: "down", b: 0, x: 0.5, y: 0.5 }] }))
      .rejects.toMatchObject({ code: "consent_invalidated" });

    // Re-confirm on bank.example to test timeout & handback race.
    const reTakeTimeout = await driver.control("conv-nav-sec", { action: "take", epoch: fence.epoch, controllerSession: "sess-1", userId: "u1" });
    fence = { ...fence, epoch: reTakeTimeout.epoch };

    // 4. Timed-out navigation fails closed with consent_invalidated and blocks subsequent typing.
    historyMode = "timeout";
    await expect(driver.input("conv-nav-sec", { fence, events: [{ t: "nav", action: "back" }] }))
      .rejects.toMatchObject({ code: "consent_invalidated" });
    await expect(driver.input("conv-nav-sec", { fence, events: [{ t: "text", s: "after-timeout" }] }))
      .rejects.toMatchObject({ code: "consent_invalidated" });
    expect(fake.commands.some((c) => c.method === "Input.insertText")).toBe(false);

    // Re-confirm, then hand back while Page.getNavigationHistory is pending -> stale_fence, no CDP navigate.
    const reTake2 = await driver.control("conv-nav-sec", { action: "take", epoch: fence.epoch, controllerSession: "sess-1", userId: "u1" });
    fence = { ...fence, epoch: reTake2.epoch };
    fake.commands.length = 0;
    historyMode = "delay-handback";
    const navWhileReturning = driver.input("conv-nav-sec", { fence, events: [{ t: "nav", action: "back" }] });
    await new Promise((r) => setTimeout(r, 15));
    const retPromise = driver.control("conv-nav-sec", { action: "return", epoch: fence.epoch, controllerSession: "sess-1", userId: "u1" });
    releaseHistory();
    await expect(navWhileReturning).rejects.toMatchObject({ code: "stale_fence" });
    await retPromise;
    expect(fake.commands.some((c) => c.method === "Page.navigateToHistoryEntry")).toBe(false);

    // 5. Graceful disconnect unblocks a pending navigation immediately without waiting for timeout.
    const reTake3 = await driver.control("conv-nav-sec", { action: "take", epoch: fence.epoch + 1, controllerSession: "sess-1", userId: "u1" });
    fence = { ...fence, epoch: reTake3.epoch };
    historyMode = "timeout";
    const pendingNavCall = driver.input("conv-nav-sec", { fence, events: [{ t: "nav", action: "back" }] });
    await new Promise((r) => setTimeout(r, 5));
    const disconnectPromise = driver.fenceLifecycle("disconnect");
    await expect(pendingNavCall).rejects.toMatchObject({ code: "lifecycle_fenced" });
    await disconnectPromise;
  });

  it("accepts the 512 MiB default bot and refuses less with a plain sentence", async () => {
    const ok = scriptedBrowser({}, { memoryMiB: 512 });
    await expect(ok.driver.observe("c", { screenshot: false, fence: BOT })).resolves.toMatchObject({ targetId: "tgt-1" });
    const small = scriptedBrowser({}, { memoryMiB: 511 });
    await expect(small.driver.observe("c", { screenshot: false, fence: BOT })).rejects.toMatchObject({
      code: "insufficient_memory",
      message: "This computer has 511 MiB of memory. Browser automation needs at least 512 MiB (1024 MiB recommended).",
    });
    expect(small.fake.commands).toHaveLength(0);
  });

  it("prewarms Chromium once with a CDP round trip, in the requested profile, without ever restarting a running browser", async () => {
    const dirs: string[] = [];
    const pipes: ReturnType<typeof scriptedBrowser>["fake"][] = [];
    const driver = new BrowserDriver({
      memoryMiB: 512,
      profileDir: "/tmp/conv-profile",
      openPipe: async (dir) => {
        dirs.push(dir);
        const fake = scriptedBrowser().fake;
        pipes.push(fake);
        return fake.pipe;
      },
    });
    // Concurrent prewarms share one launch.
    await Promise.all([driver.prewarm({ profile: "bot" }), driver.prewarm({ profile: "bot" })]);
    expect(dirs).toEqual(["/data/browser/profile"]);
    expect(pipes[0]!.commands.map((c) => c.method)).toEqual(["Browser.getVersion"]);
    // The bot-profile launch also serves conversation sessions: no restart.
    await driver.observe("c", { screenshot: false, fence: BOT });
    expect(dirs).toEqual(["/data/browser/profile"]);

    // A conversation browser already running is left alone even when prewarm asks for the bot profile.
    const convDirs: string[] = [];
    const conv = new BrowserDriver({
      memoryMiB: 1024,
      profileDir: "/tmp/conv-profile",
      openPipe: async (dir) => { convDirs.push(dir); return scriptedBrowser().fake.pipe; },
    });
    await conv.observe("c", { screenshot: false, fence: BOT });
    await conv.prewarm({ profile: "bot" });
    expect(convDirs).toEqual(["/tmp/conv-profile"]);
  });

  it("skips prewarm when memory is too small or the driver is closed, and drops a browser that finishes starting after close", async () => {
    let opened = 0;
    const small = new BrowserDriver({ memoryMiB: 256, openPipe: async () => { opened++; return scriptedBrowser().fake.pipe; } });
    await small.prewarm();
    const closedDriver = new BrowserDriver({ memoryMiB: 1024, openPipe: async () => { opened++; return scriptedBrowser().fake.pipe; } });
    await closedDriver.close();
    await closedDriver.prewarm();
    expect(opened).toBe(0);

    // Chromium is still starting when the computer stops: the late pipe is closed, never adopted.
    let finishOpen!: () => void;
    const late = scriptedBrowser().fake;
    const racing = new BrowserDriver({
      memoryMiB: 1024,
      openPipe: () => new Promise<CdpPipe>((resolve) => { finishOpen = () => resolve(late.pipe); }),
    });
    const warming = racing.prewarm();
    await new Promise((r) => setTimeout(r, 5));
    await racing.close();
    finishOpen();
    await expect(warming).rejects.toMatchObject({ code: "not_running" });
    expect(late.pipe.closed).toBe(true);
    expect(late.commands).toHaveLength(0);

    // Aborting a prewarm whose launch is in flight rejects with the abort and leaves no half-open state.
    const aborting = new BrowserDriver({
      memoryMiB: 1024,
      openPipe: (_dir, signal) => new Promise<CdpPipe>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    });
    const ac = new AbortController();
    const pending = aborting.prewarm({ signal: ac.signal });
    ac.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
  });

  it("fails the frame stream when Page.startScreencast fails, and retries it for the next subscriber", async () => {
    let failStart = true;
    const { driver, fake } = scriptedBrowser({}, {
      firstFrameFallbackMs: 60_000,
      onCommand: (cmd) => {
        if (cmd.method === "Page.startScreencast" && failStart) throw new Error("Screencast is not supported.");
        return undefined;
      },
    });
    const ac = new AbortController();
    const stream = await driver.frames("conv-f", { signal: ac.signal });
    await expect(stream.getReader().read()).rejects.toThrow("Screencast is not supported.");

    failStart = false;
    const again = await driver.frames("conv-f", { signal: ac.signal });
    const reader = again.getReader();
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.commands.filter((c) => c.method === "Page.startScreencast")).toHaveLength(2);
    fake.emit({ method: "Page.screencastFrame", sessionId: "sess-tgt-1", params: { data: WHITE_JPEG.toString("base64"), sessionId: 1 } });
    const frame = await reader.read();
    expect(frame.value?.jpeg?.byteLength).toBeGreaterThan(0);
    ac.abort();
  });

  it("captures a first frame when Chromium sends no screencast frame for a static page, and not when it does", async () => {
    const { driver, fake } = scriptedBrowser({}, { firstFrameFallbackMs: 5 });
    const ac = new AbortController();
    const reader = (await driver.frames("conv-blank", { signal: ac.signal })).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!.jpeg!).equals(WHITE_JPEG)).toBe(true);
    expect(first.value).toMatchObject({ mode: "idle", targetId: "tgt-1", w: 1280, h: 800 });
    const shots = fake.commands.filter((c) => c.method === "Page.captureScreenshot");
    expect(shots).toHaveLength(1);
    expect(shots[0]!.params).toEqual({ format: "jpeg", quality: 55 });
    ac.abort();

    // A screencast frame that arrives first makes the capture unnecessary.
    const painted = scriptedBrowser({}, {
      firstFrameFallbackMs: 30,
      onCommand: (cmd, emit) => {
        if (cmd.method === "Page.startScreencast") {
          setTimeout(() => emit({ method: "Page.screencastFrame", sessionId: cmd.sessionId, params: { data: WHITE_JPEG.toString("base64"), sessionId: 7 } }), 1);
        }
        return undefined;
      },
    });
    const ac2 = new AbortController();
    const reader2 = (await painted.driver.frames("conv-live", { signal: ac2.signal })).getReader();
    expect((await reader2.read()).value?.seq).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(painted.fake.commands.some((c) => c.method === "Page.captureScreenshot")).toBe(false);
    ac2.abort();
  });

  it("never sends the first-frame capture to a bystander once a takeover claim has started", async () => {
    const { driver, fake } = scriptedBrowser({}, { firstFrameFallbackMs: 20 });
    await driver.observe("conv-p", { screenshot: false, fence: BOT });
    const ac = new AbortController();
    const reader = (await driver.frames("conv-p", { signal: ac.signal })).getReader();
    await driver.control("conv-p", { action: "take", epoch: 1, controllerSession: "ctl", userId: "u1" });
    await new Promise((r) => setTimeout(r, 40));
    const shotsBefore = fake.commands.filter((c) => c.method === "Page.captureScreenshot").length;
    const outcome = await Promise.race([reader.read(), new Promise<"none">((r) => setTimeout(() => r("none"), 20))]);
    expect(outcome === "none" || outcome.done === true).toBe(true);
    expect(shotsBefore).toBe(0);
    ac.abort();
  });

  it("fenceLifecycle('snapshot') awaits an in-flight prewarm before releasing for sync and blocks new prewarms while fenced", async () => {
    let resolveVersion: ((value: Record<string, unknown>) => void) | undefined;
    let markVersionCalled: (() => void) | undefined;
    const versionCalled = new Promise<void>((resolve) => { markVersionCalled = resolve; });
    const { driver, fake } = scriptedBrowser({}, {
      onCommand: (cmd) => {
        if (cmd.method === "Browser.getVersion") {
          markVersionCalled?.();
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveVersion = resolve;
          });
        }
        return undefined;
      },
    });

    const prewarmDone = driver.prewarm({ profile: "bot" });
    await versionCalled;

    let fenced = false;
    const fencePromise = driver.fenceLifecycle("snapshot").then((release) => {
      fenced = true;
      return release;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fenced).toBe(false);

    resolveVersion?.({ product: "HeadlessChrome/145.0" });
    await prewarmDone;
    const release = await fencePromise;
    expect(fenced).toBe(true);

    // While snapshot fence is held, another prewarm is a no-op.
    const countBefore = fake.commands.length;
    await driver.prewarm({ profile: "bot" });
    expect(fake.commands.length).toBe(countBefore);
    if (typeof release === "function") release();
  });

  it("defers DOM/Accessibility enable off tab open, sets reduced motion + tracker blocking, and disables Accessibility on human takeover", async () => {
    const { driver, fake } = scriptedBrowser({ url: "https://news.ycombinator.com/", title: "Hacker News" });
    const ac = new AbortController();
    const stream = await driver.frames("conv-perf", { signal: ac.signal });
    const reader = stream.getReader();
    await new Promise((r) => setTimeout(r, 10));

    const methods = fake.commands.map((c) => c.method);
    expect(methods).not.toContain("DOM.enable");
    expect(methods).not.toContain("Accessibility.enable");
    expect(fake.commands.some((c) => c.method === "Emulation.setEmulatedMedia" && JSON.stringify(c.params).includes("prefers-reduced-motion"))).toBe(true);
    expect(fake.commands.some((c) => c.method === "Network.setBlockedURLs" && Array.isArray(c.params?.urls) && c.params.urls.length > 0)).toBe(true);
    const screencast = fake.commands.find((c) => c.method === "Page.startScreencast");
    expect(screencast?.params).toMatchObject({ format: "jpeg", quality: 50, maxWidth: 960, maxHeight: 600, everyNthFrame: 1 });

    // Bot observe reads AX tree lazily without requiring Accessibility.enable; human takeover disables Accessibility.
    await driver.observe("conv-perf", { screenshot: false, fence: BOT });
    expect(fake.commands.some((c) => c.method === "Accessibility.getFullAXTree")).toBe(true);
    await driver.control("conv-perf", { action: "take", epoch: 1, controllerSession: "ctl", userId: "u1" });
    expect(fake.commands.some((c) => c.method === "Accessibility.disable")).toBe(true);

    ac.abort();
    await reader.cancel();
  });

  it("allows pointer and wheel events after a verified cross-origin navigation while keeping typing blocked", async () => {
    const { driver, fake, page } = scriptedBrowser({ url: "https://news.ycombinator.com/", title: "HN" });
    await driver.observe("conv-xorigin", { screenshot: false, fence: BOT });
    const taken = await driver.control("conv-xorigin", { action: "take", epoch: 1, controllerSession: "ctl", userId: "u1" });
    const fence = { actor: "human" as const, epoch: taken.epoch, controllerSession: "ctl", userId: "u1", targetId: "tgt-1" };

    // Simulate clicking a link from HN to an external site (verified cross-origin navigation).
    page.url = "https://adventofcode.com/";
    fake.emit({ method: "Page.frameNavigated", sessionId: "sess-tgt-1", params: { frame: { id: "root", url: "https://adventofcode.com/" } } });
    await new Promise((r) => setTimeout(r, 10));

    // Pointer and wheel events succeed on the verified destination so browsing feels seamless.
    await expect(driver.input("conv-xorigin", {
      fence,
      events: [
        { t: "move", x: 0.4, y: 0.3 },
        { t: "down", b: 0, x: 0.4, y: 0.3 },
        { t: "up", b: 0, x: 0.4, y: 0.3 },
        { t: "wheel", x: 0.4, y: 0.3, dx: 0, dy: 120 },
      ],
    })).resolves.toEqual({ ok: true, epoch: taken.epoch });

    // Typing / keyboard input remains blocked until the user explicitly confirms the new origin.
    await expect(driver.input("conv-xorigin", {
      fence,
      events: [{ t: "text", s: "secret" }],
    })).rejects.toMatchObject({ code: "consent_invalidated" });
    expect(fake.commands.some((c) => c.method === "Input.insertText")).toBe(false);
  });
});
