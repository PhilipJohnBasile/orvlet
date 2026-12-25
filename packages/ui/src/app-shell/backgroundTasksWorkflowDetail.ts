// Workflow run breakdown for the Background tasks pane (specs/background-tasks.md): phases in
// order and one entry per agent, from what the run reports. Pure; absent numbers stay absent.
import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";

/** One phase of a workflow run, in order: finished, the one the run is in, or still to come. */
export interface BackgroundTaskPhase {
  name: string;
  state: "done" | "current" | "upcoming";
  /** How many rounds the run spent in the phase (absent for phases not entered). */
  rounds?: number;
}

/** One agent (ask) of a workflow run. Absent numbers are unknown, never zero. */
export interface BackgroundTaskAgent {
  key: string;
  name: string;
  phaseName?: string;
  status: "waiting" | "running" | "completed" | "failed" | "stopped";
  model?: string;
  tokens?: number;
  startedAt?: number;
  endedAt?: number;
  toolCalls?: number;
  lastTool?: string;
  /** The agent's own session, when the run service named one (opens its transcript). */
  sessionId?: string;
}

/** What the expanded workflow row shows besides the row's own fields. */
export interface WorkflowDetail {
  tokens?: number;
  model?: string;
  phases?: BackgroundTaskPhase[];
  agents?: BackgroundTaskAgent[];
}

/** What a child session reports about itself (agents started with the Agent tool). */
export interface BackgroundAgentUsage {
  tokens: number;
  model?: string;
  /** The reasoning level the agent runs at (its session's thought setting), when it reports one. */
  effort?: string;
  /** The subagents this agent started and that are running (nested subagents, row 1838). */
  children?: ReadonlyArray<{ childSessionId: string; subagentType: string; title: string; startedAt?: number }>;
}

function nodeStatus(node: WorkflowRunState["nodes"][number]): BackgroundTaskAgent["status"] {
  if (node.phase === "settled") {
    if (node.outcome === "failed") return "failed";
    if (node.outcome === "cancelled") return "stopped";
    return "completed";
  }
  return node.phase === "queued" || node.phase === "dispatched" ? "waiting" : "running";
}

/** Phases and agents of a workflow run, for the expanded row. Only what the run reports. */
export function workflowDetail(
  run: WorkflowRunState | undefined,
  sessionModel: string | undefined,
): WorkflowDetail {
  if (!run) return {};
  const entered = new Map((run.phases ?? []).map((phase) => [phase.name, phase.rounds] as const));
  const declared = run.phaseNames ?? [];
  const order = [...declared];
  for (const phase of run.phases ?? []) if (!order.includes(phase.name)) order.push(phase.name);
  const settled = run.status !== "running" && run.status !== "pending";
  const phases: BackgroundTaskPhase[] = order.map((name) => {
    const rounds = entered.get(name);
    const state: BackgroundTaskPhase["state"] =
      rounds === undefined ? "upcoming" : name === run.currentPhase && !settled ? "current" : "done";
    return { name, state, ...(rounds === undefined ? {} : { rounds }) };
  });
  const actorByRef = new Map((run.actors ?? []).map((actor) => [`${actor.siteId}#${actor.ordinal}`, actor] as const));
  const model = run.subagentModel ?? sessionModel;
  const agents: BackgroundTaskAgent[] = (run.nodes ?? [])
    .filter((node) => node.kind !== "world-read")
    .map((node) => {
      const actor =
        node.actorSiteId === undefined
          ? actorByRef.get(`${node.siteId}#${node.ordinal}`)
          : actorByRef.get(`${node.actorSiteId}#${node.actorOrdinal ?? 0}`);
      const name =
        actor?.name ?? node.instructionsHead?.slice(0, 80) ?? `${node.siteId}#${node.ordinal}`;
      const lastTool = node.lastTool
        ? node.lastTool.target
          ? `${node.lastTool.name} ${node.lastTool.target}`
          : node.lastTool.name
        : undefined;
      return {
        key: `${node.siteId}#${node.ordinal}`,
        name,
        ...(node.phaseName ? { phaseName: node.phaseName } : {}),
        status: nodeStatus(node),
        ...(model ? { model } : {}),
        ...(node.tokens !== undefined ? { tokens: node.tokens } : {}),
        ...(node.startedAt !== undefined ? { startedAt: node.startedAt } : {}),
        ...(node.endedAt !== undefined ? { endedAt: node.endedAt } : {}),
        ...(node.toolCalls !== undefined ? { toolCalls: node.toolCalls } : {}),
        ...(lastTool ? { lastTool } : {}),
        ...(actor?.sessionId ? { sessionId: actor.sessionId } : {}),
      };
    });
  return {
    ...((run.usage?.spentTokens ?? 0) > 0 ? { tokens: run.usage.spentTokens } : {}),
    ...(phases.length > 0 ? { phases } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(model ? { model } : {}),
  };
}

/** "842 tokens", "12.3k tokens", "1.2M tokens". */
export function formatBackgroundTaskTokens(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value < 1000) return `${value} tokens`;
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands < 10 ? thousands.toFixed(1) : Math.round(thousands)}k tokens`;
  }
  return `${(value / 1_000_000).toFixed(1)}M tokens`;
}

/** Elapsed time of one workflow agent: until now while it runs, else start to end. */
export function backgroundAgentElapsedMs(agent: BackgroundTaskAgent, now: number): number | null {
  if (agent.startedAt === undefined) return null;
  if (agent.status === "running" || agent.status === "waiting") return now - agent.startedAt;
  return agent.endedAt !== undefined ? agent.endedAt - agent.startedAt : null;
}

