// Per-task processing tier (specs/session-fast-mode.md). The runtime persists the task's choice
// separately from provider configuration and keeps the old boolean surface as an alias.
import type {
  SessionEntryInfo,
  SessionId,
  SessionStorePort,
  TaskServiceTierSelection,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import type { FastModeState, SetFastModeResult, SetTaskServiceTierResult } from "./runtime-method-types.js";
export type { FastModeState, SetFastModeResult, SetTaskServiceTierResult } from "./runtime-method-types.js";

export const SESSION_ENTRY_FAST_MODE = "runtime/task_fast_mode";
export const SESSION_ENTRY_TASK_SERVICE_TIER = "runtime/task_service_tier";
const TASK_SERVICE_TIER_ENTRY_ID_SUFFIX = "runtime:task_service_tier";

export class TaskServiceTierPersistenceUnavailableError extends Error {
  readonly reasonCode = "fault.taskFastMode.unavailable";

  constructor(options?: ErrorOptions) {
    super("Task processing tier could not be saved for this task.", options);
  }
}

/** Returns the canonical tier choice, converting a runtime created with only the old alias. */
export function getTaskServiceTier(
  runtime: Pick<AgentRuntimeInternal, "config">,
): TaskServiceTierSelection {
  return runtime.config.serviceTierSelection ?? (runtime.config.fastMode === true ? "priority" : "inherit");
}

/** Backward-compatible boolean view; only `priority` means fast mode is enabled. */
export function getFastMode(runtime: Pick<AgentRuntimeInternal, "config">): FastModeState {
  return { enabled: getTaskServiceTier(runtime) === "priority" };
}

export function parseTaskServiceTierEntryData(data: unknown): TaskServiceTierSelection | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const selection = (data as { selection?: unknown }).selection;
  return selection === "inherit" || selection === "priority" || selection === "default" || selection === "flex"
    ? selection
    : undefined;
}

export function parseFastModeEntryData(data: unknown): boolean | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const enabled = (data as { enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
}

/** Restores the task choice before a resumed runtime can make its first request. */
export async function restoreFastMode(runtime: AgentRuntimeInternal): Promise<void> {
  applyTaskServiceTier(runtime, "inherit");
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return;
  try {
    const currentEntries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_TASK_SERVICE_TIER,
    });
    const current = lastValid(currentEntries, parseTaskServiceTierEntryData);
    if (current !== undefined) {
      applyTaskServiceTier(runtime, current);
      return;
    }

    const legacyEntries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_FAST_MODE,
    });
    const legacy = lastValid(legacyEntries, parseFastModeEntryData);
    if (legacy !== undefined) applyTaskServiceTier(runtime, legacy ? "priority" : "inherit");
  } catch (error) {
    runtime.config.serviceTierSelection = "inherit";
    runtime.config.fastMode = false;
    runtime.logger?.warn("Task processing tier could not be restored; it is inherited for this task", {
      event: "task_service_tier.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Persists before changing runtime state, so a failed write cannot affect later requests. */
export async function setTaskServiceTierSelection(
  runtime: AgentRuntimeInternal,
  selection: TaskServiceTierSelection,
): Promise<SetTaskServiceTierResult> {
  const current = getTaskServiceTier(runtime);
  const store = runtime.sessionStore;
  if (!runtime.sessionPersisted) {
    if (!store?.createSessionWithEntries) return { status: "unavailable" };
    applyTaskServiceTier(runtime, selection);
    return { status: "applied", selection, changed: current !== selection };
  }
  if (current === selection) return { status: "applied", selection, changed: false };
  if (!store?.saveSessionEntry) return { status: "unavailable" };
  await persistTaskServiceTierEntry(store, runtime.sessionId, selection);
  applyTaskServiceTier(runtime, selection);
  return { status: "applied", selection, changed: true };
}

/** Builds the entry a new session commits atomically with its first persisted session row. */
export function createTaskServiceTierEntry(
  sessionId: SessionId,
  selection: TaskServiceTierSelection,
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:${TASK_SERVICE_TIER_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: SESSION_ENTRY_TASK_SERVICE_TIER,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { selection },
  };
}

/** The existing boolean API remains a compatibility alias for priority/inherit. */
export async function setFastModeSelection(
  runtime: AgentRuntimeInternal,
  enabled: boolean,
): Promise<SetFastModeResult> {
  const selection = enabled ? "priority" : "inherit";
  const result = await setTaskServiceTierSelection(runtime, selection);
  if (result.status === "unavailable") return result;
  return { status: "applied", enabled: result.selection === "priority", changed: result.changed };
}

function applyTaskServiceTier(
  runtime: Pick<AgentRuntimeInternal, "config">,
  selection: TaskServiceTierSelection,
): void {
  runtime.config.serviceTierSelection = selection;
  runtime.config.fastMode = selection === "priority";
}

function lastValid<T>(entries: readonly { data: unknown }[], parse: (data: unknown) => T | undefined): T | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const value = parse(entries[index]?.data);
    if (value !== undefined) return value;
  }
  return undefined;
}

async function persistTaskServiceTierEntry(
  store: SessionStorePort,
  sessionId: SessionId,
  selection: TaskServiceTierSelection,
): Promise<void> {
  await store.saveSessionEntry?.(createTaskServiceTierEntry(sessionId, selection));
}
