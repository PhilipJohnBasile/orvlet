import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("presetsFixture", {
  get: () => ipcRenderer.invoke("presets:get"),
  update: (patch: unknown) => ipcRenderer.invoke("presets:update", patch),
  sync: () => {
    void ipcRenderer.invoke("presets:sync");
  },
  catalog: () => ipcRenderer.invoke("presets:catalog"),
  selectFile: () => ipcRenderer.invoke("presets:select-file"),
  fileStat: (path: string) => ipcRenderer.invoke("presets:file-stat", path),
  fileRange: (request: { path: string; offset: number; length: number }) =>
    ipcRenderer.invoke("presets:file-range", request),
  saveFile: (request: { data: ArrayBuffer; suggestedName: string }) =>
    ipcRenderer.invoke("presets:save-file", request),
});
