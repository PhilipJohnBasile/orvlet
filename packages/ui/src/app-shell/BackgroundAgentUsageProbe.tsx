// Reads one agent's own session (model) through a lease and reports it to the Background tasks
// pane. Renders nothing (specs/background-tasks.md).
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { BackgroundWorkSummary, RunningSubagentSummary } from "@orvlet/shared/orvlet-protocol-v4";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import type { BackgroundAgentUsage } from "@/app-shell/backgroundTasksWorkflowDetail.js";

/**
 * Reads one agent's own session (model and cumulative tokens) through a lease and reports it
 * upward. Renders nothing; it exists so each agent row has a live source without a second store.
 */
export const AgentUsageProbe = memo(function AgentUsageProbe({
  childSessionId,
  onUsage,
}: {
  childSessionId: string;
  onUsage: (childSessionId: string, usage: BackgroundAgentUsage | null) => void;
}) {
  const { layer } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  useEffect(() => {
    const nextLease = layer.acquire(childSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, childSessionId]);
  const snapshot = useConversationProjection(lease).snapshot;
  const cumulative = snapshot?.usage?.cumulative;
  const tokens = cumulative ? cumulative.inputTokens + cumulative.outputTokens : null;
  const model = snapshot?.config?.model?.trim() || undefined;
  const effort = snapshot?.config?.thought?.trim() || undefined;
  const running = snapshot?.subagents?.running;
  // The subagents this agent started: a stable key so the report changes only when they do.
  const childrenKey = (running ?? []).map((child) => `${child.childSessionId}|${child.subagentType}|${child.title}`).join("\n");
  useEffect(() => {
    const children = (running ?? []).map((child) => ({
      childSessionId: child.childSessionId,
      subagentType: child.subagentType,
      title: child.title,
      ...(child.startedAt !== undefined ? { startedAt: child.startedAt } : {}),
    }));
    onUsage(childSessionId, tokens === null ? null : { tokens, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(children.length ? { children } : {}) });
    // `running` is covered by `childrenKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [childSessionId, childrenKey, effort, model, onUsage, tokens]);
  return null;
});


const NONE: readonly never[] = [];
const MAX_AGENT_SESSIONS = 64;

/** Per-agent usage kept by child session id, plus the agent sessions the pane should read. */
export function useBackgroundAgentUsage(
  works: readonly BackgroundWorkSummary[],
  subagents: { running?: readonly RunningSubagentSummary[] } | undefined,
) {
  const [agentUsage, setAgentUsage] = useState<Record<string, BackgroundAgentUsage>>({});
  const handleAgentUsage = useCallback((childSessionId: string, usage: BackgroundAgentUsage | null) => {
    setAgentUsage((current) => {
      const before = current[childSessionId];
      if (!usage) {
        if (!before) return current;
        const { [childSessionId]: _removed, ...rest } = current;
        return rest;
      }
      if (
        before &&
        before.tokens === usage.tokens &&
        before.model === usage.model &&
        before.effort === usage.effort &&
        (before.children ?? []).map((child) => child.childSessionId).join(",") === (usage.children ?? []).map((child) => child.childSessionId).join(",")
      ) {
        return current;
      }
      return { ...current, [childSessionId]: usage };
    });
  }, []);
  const agentSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agent of subagents?.running ?? NONE) ids.add(agent.childSessionId);
    for (const work of works) {
      if (work.kind === "subagent" && work.childSessionId) ids.add(work.childSessionId);
    }
    // Subagents of subagents (row 1838): each agent reports the ones it started, up to the depth limit.
    const pending = [...ids];
    while (pending.length > 0 && ids.size < MAX_AGENT_SESSIONS) {
      const id = pending.pop()!;
      for (const child of agentUsage[id]?.children ?? NONE) {
        if (ids.has(child.childSessionId)) continue;
        ids.add(child.childSessionId);
        pending.push(child.childSessionId);
      }
    }
    return [...ids];
  }, [agentUsage, works, subagents]);
  return { agentUsage, agentSessionIds, handleAgentUsage };
}
