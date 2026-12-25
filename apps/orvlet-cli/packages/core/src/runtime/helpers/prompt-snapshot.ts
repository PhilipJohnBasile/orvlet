// ============================================================
// Main-session persistent prompt snapshot (row 3321)
// ============================================================
// Persists the rendered leading system prompt messages for a main interactive session in
// `session_entry` (`runtime/prompt_snapshot`) bound to `(providerId, modelId)` and a canonical
// `promptProfileDigest` of user-controlled prompt profile settings.
//
// - App upgrades with unchanged user settings keep byte-identical leading system prompt bytes
//   across cold resume so provider prompt caches stay warm.
// - Editing any user Prompt Profile setting (`specs/prompt-profiles.md`) changes
//   `promptProfileDigest`, cleanly invalidating the snapshot so fresh system messages are built
//   and re-recorded.
// - Explicit `/reload` (or compaction) clears the snapshot and writes a `{ cleared: true }`
//   tombstone entry so cold resume rebuilds fresh system messages.
// - Tool definitions are never snapshotted because MCP/deferred tools can change mid-session.

import { createHash } from "node:crypto";
import type { ModelInputMessage } from "@orvlet/contracts";
import {
  countContextPrefixMessages,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { traceContextToLogContext, type Model, type TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { PromptSnapshot } from "../types.js";
import { resolveRuntimePromptProfile } from "./prompt-profile.js";

export type { PromptSnapshot };
export const SESSION_ENTRY_PROMPT_SNAPSHOT = "runtime/prompt_snapshot" as const;

type ModelIdentity = Pick<Model, "providerId" | "modelId">;
type PromptProfileModel = Pick<Model, "providerId" | "modelId"> & Partial<Pick<Model, "promptProfile">>;

function isMainTurnTaskType(taskType: AgentRuntimeInternal["config"]["taskType"]): boolean {
  return (
    taskType !== "subagent_child" &&
    taskType !== "workflow_child" &&
    taskType !== "nested_workflow_child"
  );
}

/** Only main interactive sessions backed by a session store use prompt snapshots (never subagents/workflows). */
export function usesPromptSnapshot(runtime: AgentRuntimeInternal): boolean {
  return (
    Boolean(runtime.sessionStore) &&
    isMainTurnTaskType(runtime.config.taskType) &&
    !runtime.config.subagentContext &&
    !runtime.config.workflowActor
  );
}

/**
 * Computes a deterministic SHA-256 digest (32 hex chars) of user-controlled prompt profile settings.
 * Deliberately excludes `appVersion` and built-in prompt copy so app upgrades preserve prompt-cache
 * stability while editing any user prompt profile input invalidates the snapshot cleanly.
 */
export function computePromptProfileDigest(
  runtime: Pick<AgentRuntimeInternal, "config">,
  model: PromptProfileModel | undefined,
): string {
  const config = runtime.config;
  const resolvedProfile = resolveRuntimePromptProfile(
    runtime,
    model as Model | undefined,
  );
  const payload = {
    agentProfile: config.agentProfile
      ? {
          id: config.agentProfile.id,
          instructions: config.agentProfile.instructions,
          name: config.agentProfile.name,
          promptProfile: config.agentProfile.promptProfile ?? null,
          readOnly: config.agentProfile.readOnly,
        }
      : null,
    language: config.language ?? null,
    outputStyle: config.outputStyle ?? null,
    promptTemplateVariables: config.promptTemplateVariables ?? null,
    promptTemplates: config.promptTemplates ?? null,
    resolvedPromptProfile: resolvedProfile ?? null,
    systemPrompt: config.systemPrompt ?? null,
    systemPromptProfile: config.systemPromptProfile ?? null,
  };
  return createHash("sha256")
    .update("orvlet:prompt-profile:v1:")
    .update(canonicalJson(payload))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Returns the active prompt snapshot when it matches the requested `(providerId, modelId)` and
 * (when present on the snapshot) the current `promptProfileDigest`.
 */
export function promptSnapshotFor(
  runtime: AgentRuntimeInternal,
  model: PromptProfileModel | undefined,
): PromptSnapshot | undefined {
  const snapshot = runtime.promptSnapshot;
  if (!snapshot || !model || !usesPromptSnapshot(runtime)) return undefined;
  if (snapshot.model.providerId !== model.providerId || snapshot.model.modelId !== model.modelId) {
    return undefined;
  }
  if (
    snapshot.promptProfileDigest !== undefined &&
    snapshot.promptProfileDigest !== computePromptProfileDigest(runtime, model)
  ) {
    return undefined;
  }
  return snapshot;
}

/** Loads the persisted prompt snapshot on session resume; read failures or invalid rows degrade cleanly. */
export async function loadPromptSnapshot(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  runtime.promptSnapshot = undefined;
  if (!usesPromptSnapshot(runtime)) return;
  try {
    const entries = await runtime.sessionStore?.sessionEntries?.({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    });
    runtime.promptSnapshot = parsePromptSnapshot(entries?.at(-1)?.data);
  } catch (error) {
    runtime.logger?.warn("Prompt snapshot read failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "prompt_snapshot.read_failed",
    });
  }
}

/**
 * Records leading rendered system prompt messages for the active session model when no matching
 * snapshot exists yet (or after a model / prompt profile change). Never runs for execution-scoped
 * overrides, subagents, or workflow actors.
 */
export async function recordPromptSnapshot(
  runtime: AgentRuntimeInternal,
  input: {
    model: PromptProfileModel;
    modelSelectionScope?: "execution";
    entries: readonly RuntimeMessageEntry[];
    traceContext: TraceContext;
  },
): Promise<void> {
  if (!usesPromptSnapshot(runtime) || promptSnapshotFor(runtime, input.model)) return;
  if (input.modelSelectionScope === "execution" || !isSessionModel(runtime, input.model)) return;
  const snapshot: PromptSnapshot = {
    model: { providerId: String(input.model.providerId), modelId: String(input.model.modelId) },
    promptProfileDigest: computePromptProfileDigest(runtime, input.model),
    system: leadingSystemMessages(input.entries),
  };
  runtime.promptSnapshot = snapshot;
  await savePromptSnapshotEntry(runtime, snapshot, input.traceContext);
}

/**
 * Clears the in-memory prompt snapshot and writes a `{ cleared: true }` tombstone entry so resumed
 * sessions never resurrect a stale pre-reload / pre-compaction snapshot. Returns whether an
 * in-memory snapshot was active before clearing.
 */
export async function clearPromptSnapshot(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<boolean> {
  if (!usesPromptSnapshot(runtime)) return false;
  const hadSnapshot = Boolean(runtime.promptSnapshot);
  runtime.promptSnapshot = null;
  await savePromptSnapshotEntry(runtime, { cleared: true }, traceContext);
  return hadSnapshot;
}

/** Builds a session_entry copy of the active prompt snapshot for a forked child session. */
export function buildForkedPromptSnapshotEntry(
  runtime: AgentRuntimeInternal,
  childSessionId: AgentRuntimeInternal["sessionId"],
) {
  const snapshot = runtime.promptSnapshot;
  if (!snapshot || !usesPromptSnapshot(runtime)) return undefined;
  return promptSnapshotEntry(childSessionId, structuredClone(snapshot));
}

/** Copies the parent's active prompt snapshot to a forked child session without failing the fork on write error. */
export async function copyPromptSnapshotToFork(
  runtime: AgentRuntimeInternal,
  childSessionId: AgentRuntimeInternal["sessionId"],
  traceContext: TraceContext,
): Promise<void> {
  const entry = buildForkedPromptSnapshotEntry(runtime, childSessionId);
  if (entry) await saveEntry(runtime, entry, traceContext);
}

function isSessionModel(runtime: AgentRuntimeInternal, model: ModelIdentity): boolean {
  const selection = runtime.getSessionModelSelection();
  return selection?.providerId === model.providerId && selection.modelId === model.modelId;
}

function leadingSystemMessages(entries: readonly RuntimeMessageEntry[]): ModelInputMessage[] {
  return entries.slice(0, countContextPrefixMessages(entries)).flatMap((entry) =>
    entry.kind !== "attachment" && entry.message.role === "system"
      ? [
          {
            role: "system" as const,
            content: structuredClone(entry.message.content),
            ...(entry.message.cacheControl
              ? { cacheControl: { ...entry.message.cacheControl } }
              : {}),
          },
        ]
      : [],
  );
}

async function savePromptSnapshotEntry(
  runtime: AgentRuntimeInternal,
  data: PromptSnapshot | { cleared: true },
  traceContext: TraceContext,
): Promise<void> {
  await saveEntry(runtime, promptSnapshotEntry(runtime.sessionId, data), traceContext);
}

/** Write failures log a warning and never interrupt the active turn or reload. */
async function saveEntry(
  runtime: AgentRuntimeInternal,
  entry: ReturnType<typeof promptSnapshotEntry>,
  traceContext: TraceContext,
): Promise<void> {
  try {
    await runtime.sessionStore?.saveSessionEntry?.(entry);
  } catch (error) {
    runtime.logger?.warn("Prompt snapshot write failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "prompt_snapshot.write_failed",
    });
  }
}

function promptSnapshotEntry(
  sessionId: AgentRuntimeInternal["sessionId"],
  data: PromptSnapshot | { cleared: true },
) {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-prompt-snapshot`,
    sessionID: sessionId,
    type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data,
  };
}

export function parsePromptSnapshot(data: unknown): PromptSnapshot | null | undefined {
  if (!isRecord(data)) return undefined;
  if (data.cleared === true) return null;
  const { model, system, promptProfileDigest } = data;
  if (
    !isRecord(model) ||
    typeof model.providerId !== "string" ||
    typeof model.modelId !== "string" ||
    !Array.isArray(system)
  ) {
    return undefined;
  }
  if (promptProfileDigest !== undefined && typeof promptProfileDigest !== "string") {
    return undefined;
  }
  const systemValid = system.every(
    (message) =>
      isRecord(message) &&
      message.role === "system" &&
      (typeof message.content === "string" || Array.isArray(message.content)) &&
      (message.cacheControl === undefined || isRecord(message.cacheControl)),
  );
  if (!systemValid) return undefined;
  return {
    model: { providerId: model.providerId, modelId: model.modelId },
    ...(promptProfileDigest !== undefined ? { promptProfileDigest } : {}),
    system: system as ModelInputMessage[],
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
