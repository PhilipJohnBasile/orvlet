import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("loadProgressFixture", {
  state: () => ipcRenderer.invoke("load-progress:state"),
  cancel: (model: string) => ipcRenderer.invoke("load-progress:cancel", model),
});
