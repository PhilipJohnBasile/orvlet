import { SessionEventType } from "@orvlet/contracts";
import {
  TURN_BRIEF_ENTRY, TURN_BRIEF_PREFERENCES_ENTRY, turnBriefPreferencesSchema, turnBriefSchema,
  type TurnBrief, type TurnBriefChanged,
} from "@orvlet/shared/turn-briefs";
import type { AgentRuntimeInternal } from "../internal.js";
import { briefState } from "./state.js";

export async function publishBrief(runtime: AgentRuntimeInternal, payload: TurnBriefChanged): Promise<void> {
  if (runtime.shuttingDown) return;
  await runtime.appendEvent(runtime.createEvent(SessionEventType.TurnBriefChanged, payload, runtime.rootTraceContext), runtime.rootTraceContext);
}

export function persistBrief(runtime: AgentRuntimeInternal, brief: TurnBrief, isCurrent: () => boolean = () => true): Promise<void> {
  brief = turnBriefSchema.parse(brief);
  const state = briefState(runtime);
  state.records.set(brief.attemptId, brief);
  const write = state.writes.catch(() => undefined).then(async () => {
    if (runtime.shuttingDown || runtime.branchGeneration !== brief.branchGeneration || !isCurrent() || state.records.get(brief.attemptId) !== brief) return;
    await state.ownerCheck?.();
    if (runtime.shuttingDown || runtime.branchGeneration !== brief.branchGeneration || !isCurrent() || state.records.get(brief.attemptId) !== brief) return;
    const store = runtime.sessionStore;
    if (!store?.saveSessionEntry) throw new Error("Turn brief storage is unavailable.");
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:turn_brief:${brief.startMessageId}:${brief.attemptId}`,
      sessionID: runtime.sessionId, type: TURN_BRIEF_ENTRY, touchSession: false,
      time: { created: brief.startedAt, updated: brief.updatedAt }, data: brief,
    });
    await state.ownerCheck?.();
    if (!runtime.shuttingDown && runtime.branchGeneration === brief.branchGeneration && isCurrent() && state.records.get(brief.attemptId) === brief) await publishBrief(runtime, { brief });
  });
  state.writes = write;
  return write;
}

export async function restoreTurnBriefs(runtime: AgentRuntimeInternal): Promise<void> {
  const state = briefState(runtime);
  state.preferences = { enabled: false };
  if (!runtime.sessionStore?.sessionEntries) return;
  let entries;
  try { entries = await runtime.sessionStore.sessionEntries({ sessionID: runtime.sessionId }); }
  catch {
    runtime.logger?.warn("Turn brief preferences could not be restored; automatic briefs remain off", { event: "turn_brief.restore_failed" });
    return;
  }
  for (const entry of entries) {
    if (entry.type === TURN_BRIEF_PREFERENCES_ENTRY) {
      const parsed = turnBriefPreferencesSchema.safeParse(entry.data);
      if (parsed.success) state.preferences = parsed.data;
    }
    if (entry.type === TURN_BRIEF_ENTRY) {
      const parsed = turnBriefSchema.safeParse(entry.data);
      if (parsed.success) {
        state.records.set(parsed.data.attemptId, parsed.data);
        state.lastStartedAt = Math.max(state.lastStartedAt, parsed.data.startedAt);
      }
    }
  }
}

export async function saveBriefPreferences(runtime: AgentRuntimeInternal, enabled: boolean): Promise<void> {
  const state = briefState(runtime);
  const write = state.writes.catch(() => undefined).then(async () => {
    if (runtime.shuttingDown) throw new Error("The task is closing.");
    await state.ownerCheck?.();
    if (!runtime.sessionStore?.saveSessionEntry) throw new Error("Turn brief storage is unavailable.");
    const now = Date.now();
    await runtime.sessionStore.saveSessionEntry({
      id: `${runtime.sessionId}:turn_brief_preferences`, sessionID: runtime.sessionId,
      type: TURN_BRIEF_PREFERENCES_ENTRY, touchSession: false,
      time: { created: now, updated: now }, data: { enabled },
    });
    await state.ownerCheck?.();
    if (runtime.shuttingDown) throw new Error("The task is closing.");
    state.preferences = { enabled };
    await publishBrief(runtime, { preferences: state.preferences });
  });
  state.writes = write;
  await write;
}
