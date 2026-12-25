import type {
  OrvletEngineSupervisorState,
  SessionDebugNetworkEntry,
  SessionDebugRound,
  SessionDebugSnapshot,
} from "@orvlet/shared";

/** What the views read from a `session/debug` snapshot (the hook's value is readonly). */
export interface SessionDebugView {
  readonly rounds: readonly SessionDebugRound[];
  readonly networkEntries: readonly SessionDebugNetworkEntry[];
  readonly cache?: SessionDebugSnapshot["cache"];
}

// Pure views of the task status bar, the model request monitor and the loaded models popover
// (specs/status-bar.md). Values that were not measured stay undefined and render as "—".

export const STATUS_BAR_ITEMS = ["speed", "cache", "requests", "models", "cost", "extensions"] as const;
export type StatusBarItem = (typeof STATUS_BAR_ITEMS)[number];
export const DEFAULT_STATUS_BAR_ITEMS: readonly StatusBarItem[] = STATUS_BAR_ITEMS;
export const STATUS_BAR_STORAGE_KEY = "orvlet.statusBar.v1";

export const STATUS_BAR_ITEM_LABELS: Record<StatusBarItem, string> = {
  speed: "Speed",
  cache: "Cache hit rate",
  requests: "Model requests",
  models: "Loaded models",
  cost: "Cost",
  extensions: "Extension widgets",
};

/** The stored item choice; unknown or repeated items are dropped, a bad value means the default. */
export function parseStatusBarItems(raw: string | null | undefined): StatusBarItem[] {
  if (!raw) return [...DEFAULT_STATUS_BAR_ITEMS];
  try {
    const value = JSON.parse(raw) as { items?: unknown };
    if (!value || !Array.isArray(value.items)) return [...DEFAULT_STATUS_BAR_ITEMS];
    const items: StatusBarItem[] = [];
    for (const item of value.items) {
      if ((STATUS_BAR_ITEMS as readonly unknown[]).includes(item) && !items.includes(item as StatusBarItem)) {
        items.push(item as StatusBarItem);
      }
    }
    return items;
  } catch {
    return [...DEFAULT_STATUS_BAR_ITEMS];
  }
}

export function serializeStatusBarItems(items: readonly StatusBarItem[]): string {
  // Stored in the bar's order regardless of the order they were turned on.
  return JSON.stringify({ items: STATUS_BAR_ITEMS.filter((item) => items.includes(item)) });
}

export function toggleStatusBarItem(items: readonly StatusBarItem[], item: StatusBarItem): StatusBarItem[] {
  return items.includes(item)
    ? items.filter((current) => current !== item)
    : STATUS_BAR_ITEMS.filter((current) => current === item || items.includes(current));
}

export interface StatusBarFacts {
  tokensPerSecond: number | undefined;
  firstTokenMs: number | undefined;
  cacheHitRate: number | undefined;
  requestCount: number;
  runningCount: number;
  completedMainTurnCount: number;
}

/** The bar's numbers from one `session/debug` snapshot. */
export function statusBarFacts(snapshot: SessionDebugView | null): StatusBarFacts {
  const rounds = snapshot?.rounds ?? [];
  const latest = rounds.at(-1);
  const requests = modelRequestRows(snapshot);
  return {
    tokensPerSecond: latest?.tokensPerSecond ?? undefined,
    firstTokenMs: latest?.timing?.cadence?.firstDeltaMs ?? latest?.timing?.firstContentMs,
    cacheHitRate: snapshot?.cache?.hitRate ?? undefined,
    requestCount: requests.length,
    runningCount: requests.filter((row) => row.status === "running" || row.status === "retrying" || row.status === "stalled").length,
    completedMainTurnCount: rounds.length,
  };
}

/** The part of a live sessions index the bar reads (`listLiveSessionsIndexes()`). */
export interface StatusBarSessionsIndex {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
  sessions: ReadonlyArray<{ sessionId: string; phase: string }>;
}

/**
 * The open task's phase in the live sessions indexes, as a key that changes when the task starts,
 * stops, finishes, fails or is interrupted (specs/status-bar.md). Indexes match by workspace
 * identity, never by a path alone, so a remote task is not mistaken for a local one.
 */
export function statusBarTaskPhaseKey(
  indexes: readonly StatusBarSessionsIndex[],
  task: { workspacePath: string; workspaceIdentity?: string; taskId: string | null },
): string {
  if (!task.taskId) return "";
  const identity = task.workspaceIdentity?.trim() || task.workspacePath;
  const phases: string[] = [];
  for (const index of indexes) {
    if ((index.workspaceIdentity?.trim() || index.workspacePath) !== identity) continue;
    const session = index.sessions.find((candidate) => candidate.sessionId === task.taskId);
    if (session) phases.push(`${index.endpointKey ?? ""}:${session.phase}`);
  }
  return phases.join("|");
}

export type ModelRequestStatus = "running" | "completed" | "failed" | "retrying" | "stalled";

export interface ModelRequestRow {
  requestId: string;
  status: ModelRequestStatus;
  purpose: string | undefined;
  providerId: string | undefined;
  modelId: string | undefined;
  startedAt: number;
  updatedAt: number;
  attempt: number | undefined;
  maxAttempts: number | undefined;
  statusCode: number | undefined;
  durationMs: number | undefined;
  baseURL: string | undefined;
  message: string | undefined;
  responseHeaderCount: number | undefined;
  /** From the main-turn round of the request, when it completed as one. */
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  tokensPerSecond: number | undefined;
  firstTokenMs: number | undefined;
}

function statusOf(entry: SessionDebugNetworkEntry): ModelRequestStatus {
  switch (entry.statusType) {
    case "model_request_started":
      return "running";
    case "model_request_completed":
      return "completed";
    case "model_request_failed":
      return "failed";
    case "model_retry_scheduled":
      return "retrying";
    case "model_stream_stalled":
      return "stalled";
  }
}

/**
 * One row per request id, latest first: the latest status event decides the status (a stall
 * after a start keeps the request open), and a completed main-turn request gets its round's
 * numbers.
 */
export function modelRequestRows(snapshot: SessionDebugView | null): ModelRequestRow[] {
  const rows = new Map<string, ModelRequestRow>();
  for (const entry of snapshot?.networkEntries ?? []) {
    const requestId = entry.requestId ?? entry.eventKey;
    const existing = rows.get(requestId);
    const status = statusOf(entry);
    const row: ModelRequestRow = existing ?? {
      requestId,
      status,
      purpose: entry.querySource,
      providerId: entry.providerId ?? entry.providerKind,
      modelId: entry.modelId,
      startedAt: entry.recordedAt,
      updatedAt: entry.recordedAt,
      attempt: undefined,
      maxAttempts: undefined,
      statusCode: undefined,
      durationMs: undefined,
      baseURL: undefined,
      message: undefined,
      responseHeaderCount: undefined,
      inputTokens: undefined,
      outputTokens: undefined,
      tokensPerSecond: undefined,
      firstTokenMs: undefined,
    };
    row.status = status;
    row.updatedAt = Math.max(row.updatedAt, entry.recordedAt);
    row.purpose ??= entry.querySource;
    row.providerId ??= entry.providerId ?? entry.providerKind;
    row.modelId ??= entry.modelId;
    if (entry.attempt !== undefined) row.attempt = entry.attempt;
    if (entry.maxAttempts !== undefined) row.maxAttempts = entry.maxAttempts;
    if (entry.statusCode !== undefined) row.statusCode = entry.statusCode;
    if (entry.durationMs !== undefined) row.durationMs = entry.durationMs;
    if (entry.baseURL) row.baseURL = entry.baseURL;
    if (entry.message) row.message = entry.message;
    if (entry.responseHeaderCount > 0) row.responseHeaderCount = entry.responseHeaderCount;
    rows.set(requestId, row);
  }
  for (const round of snapshot?.rounds ?? []) {
    const row = rows.get(round.requestId);
    if (!row) continue;
    row.inputTokens = round.usage.inputTokens;
    row.outputTokens = round.usage.outputTokens;
    row.tokensPerSecond = round.tokensPerSecond ?? undefined;
    row.firstTokenMs = round.timing?.cadence?.firstDeltaMs ?? round.timing?.firstContentMs;
  }
  return [...rows.values()].sort((left, right) => right.startedAt - left.startedAt);
}

export function describeRequestStatus(status: ModelRequestStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "retrying":
      return "Retrying";
    case "stalled":
      return "Stalled";
  }
}

export function describeQuerySource(source: string | undefined): string {
  if (!source) return "Model call";
  if (source === "main_turn") return "Agent step";
  return source.replace(/_/gu, " ").replace(/^./u, (first) => first.toUpperCase());
}

export interface LoadedModelRow {
  key: string;
  source: "engine" | "runtime";
  /** The Orvlet Engine, or the runtime's label and address. */
  where: string;
  name: string;
  kind: "chat" | "embedding" | "image";
  detail: string | undefined;
  /** How to unload it, or why it cannot be unloaded from here. */
  unload:
    | { kind: "engine"; modelId?: string }
    | { kind: "runtime"; baseUrl: string; model: string; runtime: string }
    | { kind: "none"; reason: string };
}

/** The subset of a local runtime status the popover reads (LocalRuntimeStatus on the Host). */
export interface LoadedModelsRuntime {
  baseUrl: string;
  name?: string;
  runtime: string;
  models: ReadonlyArray<{
    modelId: string;
    displayName?: string;
    loaded?: boolean;
    memoryBytes?: number;
    expiresAt?: string;
    contextWindow?: number;
  }>;
  management?: { unload: boolean };
  manageable?: boolean;
}

function formatGigabytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
}

/** Every model the engine and the probed runtimes report as loaded. */
export function loadedModelRows(
  engine: OrvletEngineSupervisorState | undefined,
  runtimes: readonly LoadedModelsRuntime[],
): LoadedModelRow[] {
  const rows: LoadedModelRow[] = [];
  const status = engine?.process === "running" ? engine.status : undefined;
  if (status?.residentSlots && status.residentSlots.length > 0) {
    for (const slot of status.residentSlots) {
      rows.push({
        key: `engine:${slot.id}`,
        source: "engine",
        where: "Orvlet Engine",
        name: slot.name || slot.id,
        kind: "chat",
        detail:
          [
            slot.alias ? `alias ${slot.alias}` : undefined,
            formatGigabytes(slot.sizeBytes),
            slot.contextTokens ? `${slot.contextTokens.toLocaleString("en-US")} context` : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        unload: { kind: "engine", modelId: slot.id },
      });
    }
  } else if (status?.model) {
    rows.push({
      key: `engine:${status.model.id}`,
      source: "engine",
      where: "Orvlet Engine",
      name: status.model.name || status.model.id,
      kind: "chat",
      detail: [formatGigabytes(status.model.weightsBytes), `${status.model.contextTokens.toLocaleString("en-US")} context`]
        .filter(Boolean)
        .join(" · "),
      unload: { kind: "engine", modelId: status.model.id },
    });
  }
  if (status?.embeddingModel) {
    rows.push({
      key: `engine-embedding:${status.embeddingModel}`,
      source: "engine",
      where: "Orvlet Engine",
      name: status.embeddingModel,
      kind: "embedding",
      detail: undefined,
      unload: { kind: "none", reason: "Unloaded by the engine when idle" },
    });
  }
  if (status?.imageModel) {
    rows.push({
      key: `engine-image:${status.imageModel}`,
      source: "engine",
      where: "Orvlet Engine",
      name: status.imageModel,
      kind: "image",
      detail: undefined,
      unload: { kind: "none", reason: "Unloaded by the engine when idle" },
    });
  }
  for (const runtime of runtimes) {
    const canUnload = runtime.management ? runtime.management.unload : runtime.manageable === true;
    for (const model of runtime.models) {
      if (model.loaded !== true) continue;
      const expires = model.expiresAt ? Date.parse(model.expiresAt) : Number.NaN;
      rows.push({
        key: `${runtime.baseUrl}:${model.modelId}`,
        source: "runtime",
        where: runtime.name ? `${runtime.name} (${runtime.baseUrl})` : runtime.baseUrl,
        name: model.displayName ?? model.modelId,
        kind: "chat",
        detail:
          [
            formatGigabytes(model.memoryBytes),
            Number.isFinite(expires) ? `unloads ${new Date(expires).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}` : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        unload: canUnload
          ? { kind: "runtime", baseUrl: runtime.baseUrl, model: model.modelId, runtime: runtime.runtime }
          : { kind: "none", reason: "This runtime unloads models itself" },
      });
    }
  }
  return rows;
}

/** The usage chip text: the recorded cost when there is one, otherwise the plain word "Usage". */
export function usageChipLabel(cost: string | undefined): string {
  return cost && cost.trim() ? cost : "Usage";
}

export interface EngineLoadedPillSummary {
  name: string;
  footprintLabel: string | undefined;
}

function formatBinaryGibibytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GiB`;
}

/** Compact resident pill summary for a loaded local Orvlet Engine model + GiB footprint. */
export function formatEngineLoadedPill(
  engine: OrvletEngineSupervisorState | undefined,
): EngineLoadedPillSummary | null {
  if (!engine || engine.process !== "running") return null;
  const model = engine.status?.model;
  if (!model) return null;
  const footprint = engine.status?.memory.processFootprintBytes ?? 0;
  const weights = model.weightsBytes ?? 0;
  const bytes = Math.max(footprint, weights) || undefined;
  return {
    name: model.name || model.id,
    footprintLabel: formatBinaryGibibytes(bytes),
  };
}
