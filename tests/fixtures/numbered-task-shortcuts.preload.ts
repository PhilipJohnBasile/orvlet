import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("shortcutFixture", {
  getSettings: () => ipcRenderer.invoke("shortcut-fixture:get"),
  updateSettings: (patch: unknown) => ipcRenderer.invoke("shortcut-fixture:update", patch),
});
