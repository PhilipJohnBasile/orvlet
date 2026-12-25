import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("monitorFixture", {
  settings: () => ipcRenderer.invoke("monitor:settings"),
  read: (limit: number) => ipcRenderer.invoke("monitor:read", limit),
  reveal: (path: string) => ipcRenderer.invoke("monitor:reveal", path),
});
