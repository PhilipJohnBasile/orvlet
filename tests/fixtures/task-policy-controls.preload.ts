import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("policyFixture", {
  workspace: process.argv
    .find((arg) => arg.startsWith("--fixture-workspace="))!
    .slice("--fixture-workspace=".length),
  call: (method: string, input: unknown) => ipcRenderer.invoke("policy-fixture", method, input),
});
