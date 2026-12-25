import { contextBridge, ipcRenderer } from "electron";
import { PlatformChannels } from "@orvlet/shared";
contextBridge.exposeInMainWorld("recordingWebpFixture", {
  output: () => ipcRenderer.invoke("recording-webp:output"),
  saveFile: (request: { data: ArrayBuffer; suggestedName: string }) =>
    ipcRenderer.invoke(PlatformChannels.SaveFile, request),
});
