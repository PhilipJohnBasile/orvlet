import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("plainComposerFixture", {
  getSettings: () => ipcRenderer.invoke("plain-composer-settings", "get"),
  updateSettings: (patch: unknown) =>
    ipcRenderer.invoke("plain-composer-settings", "update", patch),
});
