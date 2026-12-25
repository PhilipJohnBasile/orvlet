// The Orvlet Engine in the menu bar extra (specs/orvlet-engine.md, "Local models page and menu bar").
// Pure; the menu template places the section.
import {
  isOrvletEngineDownloadActive,
  type OrvletEngineActivity,
  type OrvletEngineDownload,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared/orvlet-engine";
import { formatEngineLogEntry } from "@orvlet/shared/orvlet-engine-log-format";
import type { OrvletEngineLogEntry, OrvletEngineSystemMemory } from "@orvlet/shared/orvlet-engine-monitor";

/** The Orvlet Engine section of the menu bar extra (specs/orvlet-engine.md, "Menu bar extra"). */
export interface EngineMenuSection {
  /** One status line, shown disabled. */
  status: string;
  running: boolean;
  modelLoaded: boolean;
  /** False when this build or Mac has no engine: only the status line is shown. */
  available: boolean;
  start: () => void;
  stop: () => void;
  unload: () => void;
  /** One disabled line per active download (Model library), at most three plus a summary. */
  downloads?: readonly string[];
  /** Shown when a download is active. */
  pauseDownloads?: () => void;
  /** While running: GPU memory, model and KV cache (from the engine's `monitor`). */
  memoryLine?: string;
  /** While running: chat models on this Mac for the Load Model submenu. */
  models?: readonly EngineMenuModel[];
  load?: (modelId: string) => void;
  /** While running: the last engine log entries for the Recent Log submenu. */
  logLines?: readonly string[];
  /** Settings → Model library → Engine. */
  openMonitor?: () => void;
  /** Settings → Local models. */
  openSettings?: () => void;
}

export interface EngineMenuModel {
  id: string;
  label: string;
  loaded: boolean;
}

export const LOAD_MODEL_LABEL = "Load Model";
export const RECENT_LOG_LABEL = "Recent Log";
export const ENGINE_MONITOR_LABEL = "Engine Monitor…";
export const LOCAL_MODELS_SETTINGS_LABEL = "Local Models Settings…";
export const MENU_MODEL_LIMIT = 12;
export const MENU_LOG_LIMIT = 6;
const MENU_LOG_LINE_CHARACTERS = 90;

export const PAUSE_ALL_DOWNLOADS_LABEL = "Pause All Downloads";

function formatGigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** The status line for the engine, from Main's view of it. Pure. */
export function orvletEngineMenuStatus(state: OrvletEngineSupervisorState): string {
  switch (state.process) {
    case "unavailable":
      return "Orvlet Engine: not included";
    case "starting":
      return "Orvlet Engine: starting…";
    case "failed":
      return "Orvlet Engine: stopped with an error";
    case "stopped":
      return "Orvlet Engine: stopped";
    case "running": {
      const status = state.status;
      if (status?.loadingModel) {
        // The load's own value when it reports one (specs/orvlet-engine-load-progress.md).
        const load = state.loadProgress;
        const percent =
          load?.phase === "progress" && load.model === status.loadingModel && load.fraction !== undefined
            ? ` (${Math.round(load.fraction * 100)}%)`
            : "…";
        return `Orvlet Engine: loading ${status.loadingModel}${percent}`;
      }
      const rate = orvletEngineRateLabel(state.activity);
      if (status?.model) {
        const line = `Orvlet Engine: ${status.model.name} (${formatGigabytes(status.model.weightsBytes)})`;
        return rate ? `${line}, generating ${rate}` : line;
      }
      return "Orvlet Engine: running, no model loaded";
    }
  }
}

/**
 * The generation rate the menu bar extra shows while a chat request generates ("42 tok/s"), from the
 * engine's `activity` events (specs/orvlet-engine.md, "Engine monitor"). Undefined otherwise. Pure.
 */
export function orvletEngineRateLabel(activity: OrvletEngineActivity | undefined): string | undefined {
  if (!activity?.generating) return undefined;
  const rate = activity.tokensPerSecond;
  if (rate === undefined || rate === null || !Number.isFinite(rate) || rate <= 0) return "…";
  return `${rate >= 100 ? Math.round(rate) : rate.toFixed(1).replace(/\.0$/u, "")} tok/s`;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Status lines for the engine's active downloads (specs/orvlet-engine.md, "Progress"). Pure. */
export function orvletEngineDownloadMenuLines(downloads: readonly OrvletEngineDownload[] | undefined): string[] {
  const active = (downloads ?? []).filter(isOrvletEngineDownloadActive);
  const lines = active.slice(0, 3).map((download) => {
    const name = download.displayName.split("/").pop() ?? download.displayName;
    const percent = download.totalBytes > 0 ? Math.floor((download.receivedBytes / download.totalBytes) * 100) : 0;
    switch (download.phase) {
      case "queued":
        return `Queued: ${name}`;
      case "verifying":
        return `Verifying ${name}`;
      default:
        return `Downloading ${name}: ${percent}% of ${formatSize(download.totalBytes)}`;
    }
  });
  if (active.length > 3) lines.push(`${active.length - 3} more downloads`);
  return lines;
}

/**
 * Aggregates determinate active model downloads (`downloading` or `verifying` with known
 * `totalBytes > 0`) into a clamped `[0, 1]` ratio for macOS Dock / window progress projection
 * (specs/native-desktop-edges.md), or `null` when idle, queued-only, paused, completed, failed,
 * cancelled, or lacking known total bytes. Pure.
 */
export function orvletEngineDockProgress(
  downloads: readonly Pick<OrvletEngineDownload, "phase" | "receivedBytes" | "totalBytes">[] | undefined,
): number | null {
  if (!downloads || downloads.length === 0) return null;
  let totalBytes = 0;
  let receivedBytes = 0;
  for (const download of downloads) {
    if (download.phase !== "downloading" && download.phase !== "verifying") continue;
    if (!Number.isFinite(download.totalBytes) || download.totalBytes <= 0) continue;
    const clampedReceived = Number.isFinite(download.receivedBytes)
      ? Math.min(download.totalBytes, Math.max(0, download.receivedBytes))
      : 0;
    totalBytes += download.totalBytes;
    receivedBytes += clampedReceived;
  }
  if (totalBytes <= 0) return null;
  return Math.min(1, Math.max(0, receivedBytes / totalBytes));
}

/**
 * The memory line of a running engine: Metal's allocated memory against its recommended working
 * set (GPU memory on Apple silicon), the loaded model's weights and key/value cache, and memory
 * pressure when macOS reports warning or critical. Undefined when nothing is known. Pure.
 */
export function orvletEngineMemoryMenuLine(
  state: OrvletEngineSupervisorState,
  system: OrvletEngineSystemMemory | undefined,
): string | undefined {
  if (state.process !== "running") return undefined;
  const parts: string[] = [];
  const metal = system?.metalAllocatedBytes;
  if (typeof metal === "number") {
    const workingSet = system?.metalRecommendedWorkingSetBytes;
    parts.push(`GPU memory ${formatSize(metal)}${typeof workingSet === "number" && workingSet > 0 ? ` of ${formatSize(workingSet)}` : ""}`);
  }
  const model = state.status?.model;
  if (model) parts.push(`model ${formatSize(model.weightsBytes)}`);
  const kv = state.status?.memory.kvCacheBytes;
  if (typeof kv === "number" && kv > 0) parts.push(`KV cache ${formatSize(kv)}`);
  const pressure = state.status?.conditions.memoryPressure ?? 0;
  if (pressure >= 1) parts.push(pressure >= 2 ? "memory pressure critical" : "memory pressure high");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The Load Model submenu: chat models only, the loaded one first, at most 12. Pure. */
export function orvletEngineLoadMenuModels(
  models: readonly OrvletEngineModel[],
  loadedId: string | undefined,
): EngineMenuModel[] {
  const chat = models.filter((model) => model.kind === "chat");
  const ordered = [...chat.filter((model) => model.id === loadedId), ...chat.filter((model) => model.id !== loadedId)];
  return ordered.slice(0, MENU_MODEL_LIMIT).map((model) => ({
    id: model.id,
    label: `${model.name || model.id} (${formatSize(model.sizeBytes)})`,
    loaded: model.id === loadedId,
  }));
}

/** The Recent Log submenu: the last entries, newest last, as `orvlet engine logs --stats` lines. Pure. */
export function orvletEngineLogMenuLines(logs: readonly OrvletEngineLogEntry[]): string[] {
  return logs.slice(-MENU_LOG_LIMIT).map((entry) => {
    const line = formatEngineLogEntry(entry, { stats: true });
    return line.length > MENU_LOG_LINE_CHARACTERS ? `${line.slice(0, MENU_LOG_LINE_CHARACTERS - 1)}…` : line;
  });
}
