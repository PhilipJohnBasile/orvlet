// Live refresh of a task's profile generation defaults (specs/agent-profiles.md, "Live refresh of
// generation defaults"). The loaded profile store is the subscription: when it holds a saved profile
// whose generation defaults differ from what the task shows, the task is told to refresh. No polling.
// The command carries no values; the Host re-reads the profile itself.
import { useEffect, useMemo, useRef } from "react";
import { customMainAgentProfileName } from "@orvlet/shared/agent-profiles";
import type { AgentGenerationDefaults } from "@orvlet/shared";
import { useSubagentsContextStore } from "@/store/subagentsContextStore.js";
import { useSubagentsStore } from "@/store/subagentsStore.js";
import { logger } from "@/logger.js";

const key = (value: AgentGenerationDefaults | undefined): string => JSON.stringify(value ?? null);

export function useLiveAgentProfileRefresh(input: {
  sessionId: string | null;
  profile: { id: string; generationDefaults?: AgentGenerationDefaults } | undefined;
  refresh: () => Promise<unknown>;
}): void {
  // The composer and Settings load profiles into the per-workspace context store; the legacy store is
  // the other loaded copy. Either one changing after a save is the subscription (no polling).
  const legacyAgents = useSubagentsStore((state) => state.agents);
  const contexts = useSubagentsContextStore((state) => state.contexts);
  const agents = useMemo(
    () => [...legacyAgents, ...Object.values(contexts).flatMap((context) => context.agents)],
    [legacyAgents, contexts],
  );
  const sent = useRef<string | null>(null);
  const { sessionId, profile, refresh } = input;
  useEffect(() => {
    if (!sessionId || !profile) return;
    const name = customMainAgentProfileName(profile.id);
    if (name === null) return;
    const candidates = agents.filter((agent) => agent.name === name);
    const saved = candidates.find((agent) => key(agent.generationDefaults) !== key(profile.generationDefaults));
    if (!saved) return;
    const attempt = `${sessionId}:${key(saved.generationDefaults)}`;
    if (sent.current === attempt) return;
    sent.current = attempt;
    refresh().catch((error: unknown) => logger.warn(`[v4-pane] refreshAgentProfile failed: ${String(error)}`));
  }, [agents, profile, refresh, sessionId]);
}
