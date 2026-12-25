import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("messageTimesFixture", {
  get: () => ipcRenderer.invoke("message-times:get"),
  update: (patch: unknown) => ipcRenderer.invoke("message-times:update", patch),
  rows: () => ipcRenderer.invoke("message-times:rows"),
});
