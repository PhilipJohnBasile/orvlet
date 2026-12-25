import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("libraryFixture", {
  read: () => ipcRenderer.invoke("fixture:read"),
  save: (folders: unknown) => ipcRenderer.invoke("fixture:save", folders),
  template: (action: string, model: string, edit?: unknown) =>
    ipcRenderer.invoke("fixture:template", { action, model, edit }),
});
