// Prompt-cache-aware idle compaction (specs/prompt-cache-idle.md; ledger row 1646). When the user
// turned it on and a long task sits idle, the task is compacted shortly before the provider's prompt
// cache of its last request is expected to expire, so the next message does not pay for the whole
// uncached prompt. The compaction is an ordinary `compact` command through the task's command
// executor (the same admission, ordering and compaction row as a typed /compact); it never runs
// while a turn, an approval or a queued input is pending, and it is checked again when it fires.
// The resume estimate answers `session/estimateResume` for the composer's warning.
import { getLastModelRequest } from "@orvlet/adapters/model";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import {
  estimateResume,
  sessionEstimateResumeParamsSchema,
  type SessionEstimateResumeResult,
  normalizeIdleCacheCompaction,
  planIdleCacheCompaction,
  promptCacheLifetimeMs,
  type ResumeEstimate,
} from "@orvlet/shared/prompt-cache-idle";
import type { OrvletProtocolAgentServerContext, OrvletProtocolSessionRecord } from "./server-types.js";

export const IDLE_CACHE_COMPACTION_CLIENT_ID = "idle-cache-compaction";

interface SchedulerDeps {
  context: OrvletProtocolAgentServerContext;
  execute: (envelope: CommandEnvelope) => Promise<unknown>;
  /** Queue items waiting in this task; a waiting input is about to run, so nothing is compacted. */
  queueLength: (sessionId: string) => number;
  now?: () => number;
  /** The task's cache facts; the default reads the runtime and the last model request. */
  readFacts?: (record: OrvletProtocolSessionRecord) => CacheFacts;
}

interface CacheFacts {
  usage:
    | { at: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; prefillTokensPerSecond?: number }
    | undefined;
  lifetimeMs: number | undefined;
  local: boolean;
}

function cacheFacts(record: OrvletProtocolSessionRecord): CacheFacts {
  const usage = record.app.runtime.getLastMainRequestUsage?.();
  const last = getLastModelRequest(record.app.sessionId);
  const controls = last?.cacheControls;
  return {
    usage,
    lifetimeMs: promptCacheLifetimeMs(controls),
    local: controls?.surface === "orvlet-engine",
  };
}

function isBusy(record: OrvletProtocolSessionRecord): boolean {
  return (
    record.activeAbortController !== undefined ||
    record.app.runtime.getActiveForegroundExecutionId() !== undefined ||
    record.app.runtime.getActiveTurnInfo?.() !== undefined
  );
}

export function createIdleCacheCompactionScheduler(deps: SchedulerDeps) {
  const now = deps.now ?? Date.now;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The due time last logged per task, so an unchanged plan is not logged again. */
  const loggedDueAt = new Map<string, number>();

  const clearTimer = (sessionId: string): boolean => {
    const timer = timers.get(sessionId);
    if (timer) clearTimeout(timer);
    return timers.delete(sessionId);
  };

  /** Cancels a pending idle compaction (the setting was turned off). */
  const clear = (sessionId: string): void => {
    loggedDueAt.delete(sessionId);
    if (!clearTimer(sessionId)) return;
    deps.context.logger?.info("Idle compaction cancelled", {
      event: "compact.idle_cache.cancelled",
      module: "bootstrap.orvlet_protocol",
      sessionId,
    });
  };

  const plan = (record: OrvletProtocolSessionRecord) => {
    const { usage, lifetimeMs, local } = (deps.readFacts ?? cacheFacts)(record);
    if (!usage) return undefined;
    return planIdleCacheCompaction({
      preference: normalizeIdleCacheCompaction(deps.context.appRuntimePreferences.idleCacheCompaction),
      lastRequestAt: usage.at,
      lifetimeMs,
      contextTokens: usage.inputTokens,
      now: now(),
      local,
    });
  };

  const fire = async (record: OrvletProtocolSessionRecord): Promise<void> => {
    const sessionId = record.app.sessionId;
    timers.delete(sessionId);
    loggedDueAt.delete(sessionId);
    if (deps.context.sessions.get(sessionId) !== record) return;
    // A turn or approval since: its end schedules again from the new request.
    if (isBusy(record) || deps.queueLength(sessionId) > 0) return;
    const current = plan(record);
    if (current?.kind !== "schedule" || current.dueAt > now() + 1_000) {
      if (current?.kind === "schedule") noteIdle(record);
      return;
    }
    deps.context.logger?.info("Idle task compacted before its prompt cache expires", {
      event: "compact.idle_cache.started",
      expiresAt: new Date(current.expiresAt).toISOString(),
      module: "bootstrap.orvlet_protocol",
      sessionId,
    });
    try {
      await deps.execute({
        baseRevision: 0,
        clientId: IDLE_CACHE_COMPACTION_CLIENT_ID,
        commandId: `idle-cache-compact-${sessionId}-${now()}`,
        issuedAt: now(),
        payload: {},
        sessionId,
        type: "compact",
      } as CommandEnvelope);
    } catch (error) {
      // A rejected compaction (one already running, a restore warning) leaves the task as it is.
      deps.context.logger?.warn("Idle cache compaction was not started", {
        error: error instanceof Error ? error.message : String(error),
        event: "compact.idle_cache.rejected",
        module: "bootstrap.orvlet_protocol",
        sessionId,
      });
    }
  };

  /** The task became idle: schedule (or cancel) its idle compaction from its last request. */
  const noteIdle = (record: OrvletProtocolSessionRecord): void => {
    const sessionId = record.app.sessionId;
    const replaced = clearTimer(sessionId);
    const previousDueAt = loggedDueAt.get(sessionId);
    loggedDueAt.delete(sessionId);
    const current = plan(record);
    if (current?.kind !== "schedule") return;
    const timer = setTimeout(() => void fire(record), Math.max(0, current.dueAt - now()));
    timer.unref?.();
    timers.set(sessionId, timer);
    loggedDueAt.set(sessionId, current.dueAt);
    if (previousDueAt === current.dueAt) return;
    // Times only (specs/prompt-cache-idle.md); a later entry for the same task reschedules it.
    deps.context.logger?.info("Idle compaction scheduled", {
      dueAt: new Date(current.dueAt).toISOString(),
      event: "compact.idle_cache.scheduled",
      expiresAt: new Date(current.expiresAt).toISOString(),
      module: "bootstrap.orvlet_protocol",
      replaced,
      sessionId,
    });
  };

  return {
    noteIdle,
    clear,
    /** For tests: whether a compaction is scheduled for the task. */
    isScheduled: (sessionId: string) => timers.has(sessionId),
  };
}

/** `session/estimateResume`: what resuming this idle task would cost, from local facts only. */
export function estimateSessionResume(
  record: OrvletProtocolSessionRecord,
  options: { inputPerMillionUsd?: number; prefillTokensPerSecond?: number; now?: number } = {},
): ResumeEstimate {
  const { usage, lifetimeMs, local } = cacheFacts(record);
  // The task's own measured prefill speed (server timings) unless the caller supplies one.
  const prefillTokensPerSecond = options.prefillTokensPerSecond ?? usage?.prefillTokensPerSecond;
  return estimateResume({
    lastRequestAt: usage?.at,
    lifetimeMs,
    contextTokens: usage?.inputTokens ?? 0,
    now: options.now ?? Date.now(),
    local,
    ...(options.inputPerMillionUsd !== undefined ? { inputPerMillionUsd: options.inputPerMillionUsd } : {}),
    ...(prefillTokensPerSecond !== undefined ? { prefillTokensPerSecond } : {}),
  });
}

/** `session/estimateResume`; an unknown or closed session has no facts to estimate from. */
export function querySessionEstimateResume(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): SessionEstimateResumeResult {
  const params = sessionEstimateResumeParamsSchema.parse(rawParams);
  const record = context.sessions.get(params.sessionId);
  const estimate: ResumeEstimate = record
    ? estimateSessionResume(record, params.inputPerMillionUsd !== undefined ? { inputPerMillionUsd: params.inputPerMillionUsd } : {})
    : { kind: "unknown", contextTokens: 0 };
  // Kind and numbers only (specs/prompt-cache-idle.md): no prompt, no price list.
  context.logger?.info("Resume estimate answered", {
    event: "session.estimate_resume",
    module: "bootstrap.orvlet_protocol",
    sessionId: params.sessionId,
    ...estimateLogFields(estimate),
  });
  return { sessionId: params.sessionId, estimate };
}

/** Log fields of an estimate; "size" because the log redactor hides every key that names tokens. */
function estimateLogFields(estimate: ResumeEstimate): Record<string, string | number> {
  switch (estimate.kind) {
    case "cached":
      return { kind: estimate.kind, size: estimate.contextTokens, expiresAt: new Date(estimate.expiresAt).toISOString() };
    case "expired":
      return {
        kind: estimate.kind,
        size: estimate.uncachedTokens,
        idleMs: Math.round(estimate.idleMs),
        ...(estimate.costUsd !== undefined ? { costUsd: estimate.costUsd } : {}),
      };
    case "local":
      return {
        kind: estimate.kind,
        size: estimate.contextTokens,
        ...(estimate.prefillSeconds !== undefined ? { prefillSeconds: estimate.prefillSeconds } : {}),
        ...(estimate.idleMs !== undefined ? { idleMs: Math.round(estimate.idleMs) } : {}),
      };
    case "unknown":
      return { kind: estimate.kind, size: estimate.contextTokens };
  }
}
