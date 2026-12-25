import { resolveExecutionState, type ExecutionState } from "@orvlet/shared";
import {
  clampPermissionMode,
  isPermissionModeAllowed,
  permissionModeBlockedMessage,
} from "@orvlet/shared/managed-requirements";
import {
  SESSION_ENTRY_EXECUTION_STATE,
  SessionEventType,
  type CollaborationMode,
  type TraceContext,
  type SessionId,
  type SessionEntryInfo,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import {
  unpublishedPermissionGrants,
  recoverPendingPermissionGrant,
} from "./permission-grant-recovery.js";
import { assertUnattendedModeRaiseAllowed } from "./unattended-mode-latch.js";

export function readRuntimeExecutionState(runtime: AgentRuntimeInternal): ExecutionState {
  // A workflow actor follows its parent's live mode (specs/dynamic-workflows.md, "Permission mode").
  const inherited = runtime.inheritedExecutionState?.();
  const state = resolveExecutionState(inherited ?? runtime.config);
  // Managed requirements (specs/managed-policy.md): a disallowed mode reads as the least permissive
  // allowed one, however it got into the configuration.
  const mode = clampPermissionMode(runtime.config.managedRequirements, state.mode);
  return mode === state.mode ? state : { ...state, mode };
}

/** The permission mode tool calls are checked with; see {@link readRuntimeExecutionState}. */
export function readRuntimePermissionMode(runtime: AgentRuntimeInternal): CollaborationMode {
  const mode = runtime.inheritedExecutionState
    ? readRuntimeExecutionState(runtime).mode
    : (runtime.config.mode ?? "build");
  return clampPermissionMode(runtime.config.managedRequirements, mode) as CollaborationMode;
}

/** Throws when the administrator's requirements do not allow `mode` (specs/managed-policy.md). */
export function assertPermissionModeAllowed(runtime: AgentRuntimeInternal, mode: string): void {
  if (!isPermissionModeAllowed(runtime.config.managedRequirements, mode)) {
    throw new Error(permissionModeBlockedMessage(mode, runtime.config.managedRequirements));
  }
}

async function persistExecutionState(
  runtime: AgentRuntimeInternal,
  state = readRuntimeExecutionState(runtime),
): Promise<void> {
  if (!runtime.sessionPersisted || !runtime.sessionStore?.saveSessionEntry) return;
  await runtime.sessionStore.saveSessionEntry(buildExecutionStateEntry(runtime.sessionId, state));
}

export function buildExecutionStateEntry(
  sessionId: SessionId,
  state: ExecutionState,
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-execution-state`,
    sessionID: sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: state,
  };
}

/** Authority and Plan It is a consumed state; failure to save does not publish successful shortcuts, nor changes memory in advance. */
export async function applyRuntimeExecutionState(
  runtime: AgentRuntimeInternal,
  input: { mode?: string; planEnabled?: boolean },
  cause: { source: "command" | "tool"; toolCallId?: string; traceContext?: TraceContext },
): Promise<ExecutionState> {
  if (runtime.permissionFullAccessPending)
    throw new Error("Permission update is busy; retry mode change");
  if (unpublishedPermissionGrants.has(runtime)) await recoverPendingPermissionGrant(runtime);
  const previous = readRuntimeExecutionState(runtime);
  const next = resolveExecutionState(input, previous);
  assertPermissionModeAllowed(runtime, next.mode);
  assertUnattendedModeRaiseAllowed(runtime, previous.mode, next.mode);
  if (next.mode === previous.mode && next.planEnabled === previous.planEnabled) return next;
  if (next.planEnabled && !previous.planEnabled) {
    const goal = await runtime.readSessionTargetForContext?.(
      cause.traceContext ?? runtime.rootTraceContext,
    );
    if (goal?.status === "active")
      throw new Error("Plan and Goal cannot be active at the same time.");
  }
  await persistExecutionState(runtime, next);
  runtime.config.mode = next.mode;
  runtime.config.planEnabled = next.planEnabled;
  if (previous.planEnabled !== next.planEnabled)
    runtime.needsPlanModeExitReminder = !next.planEnabled;
  const trace = cause.traceContext ?? runtime.rootTraceContext;
  await runtime.appendEvent(
    runtime.createEvent(
      SessionEventType.SessionModeChanged,
      {
        ...next,
        previousMode: previous.mode,
        previousPlanEnabled: previous.planEnabled,
        source: cause.source,
        ...(cause.toolCallId ? { toolCallId: cause.toolCallId } : {}),
      },
      trace,
    ),
    trace,
  );
  return next;
}
