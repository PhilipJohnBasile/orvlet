import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("knowledgeFixture", {
  workspace: process.argv
    .find((value) => value.startsWith("--fixture-workspace="))
    ?.slice("--fixture-workspace=".length),
  call: (method: string, request: unknown) => ipcRenderer.invoke("knowledge:call", method, request),
  subscribe: (callback: (event: unknown) => void) => {
    const listener = (_event: unknown, change: unknown) => callback(change);
    ipcRenderer.on("knowledge:change", listener);
    return () => ipcRenderer.removeListener("knowledge:change", listener);
  },
});
