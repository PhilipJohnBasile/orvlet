import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("quantizationMatrixFixture", {
  view: () => ipcRenderer.invoke("quantization-matrix:view"),
  compare: (modelIds: readonly string[]) => ipcRenderer.invoke("quantization-matrix:compare", modelIds),
});
