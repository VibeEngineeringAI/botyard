const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("botyardDesktop", {
  version: () => ipcRenderer.invoke("botyard:version"),
  platform: process.platform,
  openExternal: url => ipcRenderer.invoke("botyard:open-external", url),
});
