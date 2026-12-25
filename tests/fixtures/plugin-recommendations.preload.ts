import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("pluginFixture", {
  workspace: process.argv
    .find((arg) => arg.startsWith("--fixture-workspace="))!
    .slice("--fixture-workspace=".length),
  call: (method: string, input: unknown) => ipcRenderer.invoke("plugin-fixture", method, input),
});
