import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, screen, session, shell } from "electron";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { restoreBounds, saveBounds } from "./bounds.ts";
import { serve } from "./protocol.ts";
import { confirmUnsavedClose } from "./unload.ts";
import { appUrl, deepLink, devOrigin, externalUrl, trustedPage } from "./urls.ts";

const dev = !app.isPackaged && process.env.BOTYARD_VITE_URL;
const entry = dev ? devOrigin(dev) : appUrl;
const smoke = !app.isPackaged && process.argv.includes("--botyard-smoke");
const web = path.join(import.meta.dirname, "web");
let win: BrowserWindow | null = null;
let ready = false;
let route = process.argv.map(deepLink).find(Boolean);
// The page that asked to route deep links itself. Routing in the page goes through its unsaved-changes
// guards; loading a new hash would change the address under an editor the person chose to keep.
let routing: Electron.WebContents | null = null;

// The standard scheme gives the local bundle an origin and relative URLs.
// Leaving it outside the secure scheme list permits fetch to HTTP LAN servers.
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, supportFetchAPI: true, corsEnabled: true } }]);

function target() {
  return entry + (route ? (dev ? route.slice(1) : "#" + route) : "");
}

function receive(input: string) {
  const next = deepLink(input);
  if (!next) return;
  if (win) {
    // The page owns its address from here, so a later window reopen does not replay this link.
    if (routing === win.webContents && trustedPage(routing.getURL(), entry)) routing.send("botyard:navigate", next);
    else {
      route = next;
      void win.loadURL(target());
    }
    if (win.isMinimized()) win.restore();
    win.focus();
  } else {
    route = next;
    if (ready) void openWindow();
  }
}

async function openExternal(input: unknown) {
  const url = externalUrl(input);
  if (url) await shell.openExternal(url.href);
}

async function openWindow() {
  const boundsFile = path.join(app.getPath("userData"), "window.json");
  const window = new BrowserWindow({
    ...restoreBounds(boundsFile, screen.getPrimaryDisplay().workArea, screen.getAllDisplays().map(d => d.workArea)),
    title: "Botyard", backgroundColor: "#F6F7F9", icon: path.join(web, "icons/icon-512.png"),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: !!dev,
      preload: path.join(import.meta.dirname, "preload.cjs") },
  });
  win = window;
  window.on("close", () => saveBounds(boundsFile, window.getNormalBounds()));
  window.on("closed", () => { win = null; routing = null; });
  confirmUnsavedClose(window, app, (parent, options) => dialog.showMessageBox(parent, options));
  const contents = window.webContents;
  // Cleared on commit, not on start: a blocked or failed navigation leaves the subscribed page in place.
  // A handshake still in flight from the old document fails the trust check, as its senderFrame is gone.
  contents.on("did-navigate", () => { if (routing === contents) routing = null; });
  contents.on("render-process-gone", () => { if (routing === contents) routing = null; });
  contents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-frame-navigate", event => {
    if (event.isMainFrame && trustedPage(event.url, entry)) return;
    event.preventDefault();
    if (event.isMainFrame) void openExternal(event.url);
  });
  contents.on("will-redirect", event => {
    if (!event.isMainFrame || !trustedPage(event.url, entry)) event.preventDefault();
  });
  await window.loadURL(target());
  if (smoke) {
    await (await import("./smoke.ts")).captureChat(window);
    app.quit();
  }
}

app.on("open-url", (event, url) => { event.preventDefault(); receive(url); });
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, args) => {
    for (const arg of args) receive(arg);
    if (!win && ready) void openWindow();
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.whenReady().then(async () => {
    if (app.isPackaged) app.setAsDefaultProtocolClient("botyard");
    if (!dev) {
      const root = await realpath(web);
      protocol.handle("app", req => serve(root, req));
    }
    const allowMic = (permission: string, requestingOrigin: string, mediaTypes?: string[], requireExplicit = false) =>
      permission === "media" &&
      trustedPage(requestingOrigin, entry) &&
      (mediaTypes ? mediaTypes.length > 0 && mediaTypes.every(type => type === "audio") : !requireExplicit);
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
      allowMic(permission, requestingOrigin, details.mediaType ? [details.mediaType] : undefined, false));
    session.defaultSession.setPermissionRequestHandler((wc, permission, done, details) => {
      const origin = details.requestingUrl || wc.getURL();
      const mediaTypes = "mediaTypes" in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined;
      done(allowMic(permission, origin, mediaTypes, true));
    });
    for (const channel of ["botyard:version", "botyard:open-external", "botyard:route-links"]) {
      ipcMain.handle(channel, (event, input: unknown) => {
        if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
          !trustedPage(event.senderFrame.url, entry)) throw new Error("Untrusted window.");
        if (channel === "botyard:route-links") {
          routing = win.webContents;
          return;
        }
        return channel === "botyard:version" ? app.getVersion() : openExternal(input);
      });
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
      { role: "fileMenu" }, { role: "editMenu" },
      { label: "View", submenu: [{ role: "reload" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
      { role: "windowMenu" },
    ]));
    ready = true;
    app.on("activate", () => { if (!win) void openWindow(); });
    await openWindow();
  }).catch(error => { console.error(error); app.exit(1); });
}
