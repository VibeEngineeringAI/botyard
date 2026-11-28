const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("botyardDesktop", {
  version: () => ipcRenderer.invoke("botyard:version"),
  platform: process.platform,
  openExternal: url => ipcRenderer.invoke("botyard:open-external", url),
  // The page routes botyard:// links itself once it subscribes; until then the shell loads them.
  onDeepLink: callback => {
    const listener = (_event, route) => callback(route);
    ipcRenderer.on("botyard:navigate", listener);
    // Refused only for a page the shell does not trust; links then keep loading the window instead.
    ipcRenderer.invoke("botyard:route-links").catch(error => console.warn("Deep links stay with the shell:", error.message));
    return () => ipcRenderer.removeListener("botyard:navigate", listener);
  },
});
