// Reads a task's AI run records and builds its per-AI usage (specs/multi-ai-chat.md, row 3231).
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import { AI_RUN_SESSION_ENTRY_TYPE, aiRunRecordSchema } from "@orvlet/shared/ai-participants";
import { candidatesFromOutcomes } from "@orvlet/shared/ai-outcome-history";
import { readAiOutcomes } from "@orvlet/shared/ai-outcome-history-node";
import { AI_SUGGESTIONS_ENTRY_TYPE, suggestAi } from "@orvlet/shared/ai-suggestion";
import { readLibraryModelFits } from "@orvlet/shared/local-model-library-fit-node";
import { loadExternalAgentCatalog } from "@orvlet/shared/external-agents-node";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { AI_TASK_BUDGET_ENTRY_TYPE, aiTaskBudgetSchema, buildTaskAiUsage, evaluateTaskAiBudget, type TaskAiUsageInput } from "@orvlet/shared/ai-usage";

export async function readTaskAiUsage(store: unknown, sessionId: string, usage: TaskAiUsageInput) {
  const entries = await (store as Partial<Pick<SessionStorePort, "sessionEntries">> | undefined)?.sessionEntries?.({
    sessionID: sessionId as SessionId,
    type: AI_RUN_SESSION_ENTRY_TYPE,
  });
  const runs = (entries ?? []).flatMap((entry) => {
    const parsed = aiRunRecordSchema.safeParse(entry.data);
    return parsed.success ? [parsed.data] : [];
  });
  const view = buildTaskAiUsage(runs, usage, Date.now());
  const suggestionEntries = await (store as Partial<Pick<SessionStorePort, "sessionEntries">> | undefined)?.sessionEntries?.({
    sessionID: sessionId as SessionId,
    type: AI_SUGGESTIONS_ENTRY_TYPE,
  });
  const suggestionsOn = (suggestionEntries?.at(-1)?.data as { enabled?: unknown } | undefined)?.enabled !== false;
  const latest = [...runs].sort((left, right) => right.startedAt - left.startedAt)[0];
  const taskClass = latest?.taskClass ?? "general";
  const offline = currentOfflineModeState()?.isOffline() ?? false;
  // Only AIs that can take the next turn are candidates: the built-in agent, and external agents still set up and not turned off.
  const installed = new Set(
    (await loadExternalAgentCatalog(process.env).catch(() => undefined))?.catalog.filter((entry) => !entry.disabled).map((entry) => entry.id) ?? [],
  );
  // What the model library says about each local model on this Mac: weights from the files on disk, KV cache from the config,
  // the library's own memory-fit estimate against this Mac (cached per model and revision).
  const libraryFits = new Map((await readLibraryModelFits(process.env).catch(() => [])).map((entry) => [entry.id, entry.estimate.level]));
  const latestModel = latest?.ai.runner === "orvlet" ? latest.modelsUsed?.[0] : undefined;
  const candidates = candidatesFromOutcomes(await readAiOutcomes(), taskClass).map((candidate) => {
    const modelId = candidate.ai.id.startsWith("model:") ? candidate.ai.modelId : undefined;
    if (modelId !== undefined) {
      // A local model is a candidate only while the library still lists it, and never when it does not fit this Mac.
      const level = libraryFits.get(modelId);
      if (latestModel !== undefined && modelId === latestModel) {
        return { ...candidate, unavailableReason: "Already the model in use" };
      }
      return level === undefined ? candidate : { ...candidate, localFit: level === "too-large" ? ("does-not-fit" as const) : level === "unknown" ? undefined : level };
    }
    if (candidate.ai.id !== "orvlet" && !installed.has(candidate.ai.id)) return { ...candidate, unavailableReason: "Not set up on this Mac" };
    return offline && candidate.ai.location !== "local" ? { ...candidate, unavailableReason: "Work offline is on" } : candidate;
  });
  const suggested = suggestAi({ enabled: suggestionsOn, taskType: taskClass, currentAiId: latest?.ai.id ?? "orvlet", candidates });
  const suggestion = {
    state: suggested.state,
    taskClass,
    ...(suggested.state === "suggest"
      ? {
          aiId: suggested.aiId,
          title: suggested.title,
          reason: suggested.reason.slice(0, 500),
          ...(candidates.find((candidate) => candidate.ai.id === suggested.aiId)?.ai.modelId
            ? { providerId: candidates.find((candidate) => candidate.ai.id === suggested.aiId)?.ai.providerId, modelId: candidates.find((candidate) => candidate.ai.id === suggested.aiId)?.ai.modelId }
            : {}),
        }
      : {}),
    ...(suggested.state === "none" ? { reason: suggested.reason.slice(0, 500) } : {}),
  };
  const savedEntries = await (store as Partial<Pick<SessionStorePort, "sessionEntries">> | undefined)?.sessionEntries?.({
    sessionID: sessionId as SessionId,
    type: AI_TASK_BUDGET_ENTRY_TYPE,
  });
  const saved = aiTaskBudgetSchema.safeParse((savedEntries?.at(-1)?.data as { budget?: unknown } | undefined)?.budget);
  if (view) view.suggestion = suggestion;
  if (!view || !saved.success) return view;
  const { version: _version, ...limits } = saved.data;
  if (Object.keys(limits).length === 0) return view;
  const status = evaluateTaskAiBudget(view, limits);
  return { ...view, budget: { ...limits, state: status.state, ...("reason" in status ? { reason: status.reason.slice(0, 400) } : {}) } };
}
