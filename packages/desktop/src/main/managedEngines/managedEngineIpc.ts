// IPC for managed external engine installs (specs/managed-engine-installs-row-1631.md). Main
// validates every request; the renderer names only an engine id and a catalog revision.
import { BrowserWindow, dialog, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { ManagedEnginesStatus } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineManager } from "./managedEngineManager.js";

/** Sends a status change to every window, so each Local models page agrees. */
export function broadcastManagedEnginesStatus(status: ManagedEnginesStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.ManagedEnginesStatusChanged, status);
  }
}

/** Main's open dialog for one GGUF model file, attached to the focused window. */
export async function chooseGgufModelFile(engine?: string): Promise<string | undefined> {
  const directory = engine === "mlx-lm" || engine === "rapid-mlx" || engine === "mtplx" || engine === "mlx-serve" || engine === "vllm-metal" || engine === "sglang";
  const owner = BrowserWindow.getFocusedWindow();
  const options: Electron.OpenDialogOptions = {
    title: directory ? `Choose an installed local library model folder for ${engine === "mlx-lm" ? "MLX LM" : engine === "sglang" ? "SGLang" : engine === "vllm-metal" ? "vLLM Metal" : engine === "mlx-serve" ? "native mlx-serve" : engine === "mtplx" ? "MTPLX" : "Rapid-MLX"}` : `Choose a GGUF model for ${engine === "mistralrs" ? "mistral.rs" : engine === "lmstudio-llmster" ? "LM Studio/llmster" : "llama.cpp"}`,
    properties: [directory ? "openDirectory" : "openFile"],
    ...(directory ? {} : { filters: [{ name: "GGUF models", extensions: ["gguf"] }] }),
  };
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}

export function registerManagedEngineIpc(manager: ManagedEngineManager): void {
  ipcMain.handle(PlatformChannels.ManagedEnginesRefreshExternal, (_event,payload:unknown)=>{if(payload!==undefined)throw new Error("Inventory takes no paths or commands.");return manager.refreshExternal();});
  ipcMain.handle(PlatformChannels.ManagedEnginesPreviewExternal, (_event,payload:unknown)=>manager.previewExternal(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesUpdateExternal, (_event,payload:unknown)=>manager.updateExternal(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesSetReleaseChannel, (_event,payload:unknown)=>manager.setReleaseChannel(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesResolveLatest, (_event,payload:unknown)=>manager.resolveLatest(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesCheckUpdates, (_event, payload: unknown) => { if (payload !== undefined) throw new Error("Update checks take no paths or commands."); return manager.checkForUpdates(); });
  ipcMain.handle(PlatformChannels.ManagedEnginesGetStatus, () => manager.status());
  ipcMain.handle(PlatformChannels.ManagedEnginesPreview, (_event, payload: unknown) => manager.preview(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesInstall, (_event, payload: unknown) => manager.install(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesCancel, (_event, payload: unknown) => manager.cancel(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesRollback, (_event, payload: unknown) => manager.rollback(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesChooseModel, (_event, payload: unknown) => manager.chooseModel(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesStart, (_event, payload: unknown) => manager.startEngine(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesRemove, (_event, payload: unknown) => manager.remove(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesStop, (_event, payload: unknown) => manager.stopEngine(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesOpenWebUi, (_event, payload: unknown) => manager.openWebUi(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesOpenLog, (_event, payload: unknown) => manager.openLog(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesSetActive, (_event, payload: unknown) => manager.setActive(payload));
  ipcMain.handle(PlatformChannels.ManagedEnginesInspectHealth, (_event, payload: unknown) => manager.inspectHealth(payload));
}
