import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("pagedKvFixture", {
  state: () => ipcRenderer.invoke("paged-kv:state"),
  models: () => ipcRenderer.invoke("paged-kv:models"),
  load: (model: string, contextTokens: number | undefined, options: unknown) =>
    ipcRenderer.invoke("paged-kv:load", model, contextTokens, options),
});
