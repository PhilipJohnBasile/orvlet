import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import { workflowSubagentModelCardLabel } from "./subagent-model-label.js";
import type { WorkflowTimelineModel } from "./timeline-model.js";

/**
 * Reference material for the card sheet details and the page-foot summary line. The sidebar state sheet summary line reads from here too - the same run must say the same thing on both sides.
 *
 * Pure function + injected formatMessage: the store's intl light has no ICU duplication, no repeating each key.
 */
type FormatMessage = (
  descriptor: { id: string },
  values?: Record<string, string | number>,
) => string;

export interface TimelineCounts {
  phases: number;
  /** The number of non-repeated sub-agent trails (synthetic trails are not counted). */
  agents: number;
  steps: number;
}

export function timelineCounts(
  model: WorkflowTimelineModel,
  graph: WorkflowCausalityGraphData | undefined,
): TimelineCounts {
  const lanes = new Set<string>();
  for (const station of model.stations) {
    for (const pill of station.pills) if (pill.laneClass === "agent") lanes.add(pill.lane.id);
  }
  // The draft does not paint the pill; the number of sub-agents is supplied directly by the scanner.
  const agents = model.draft?.agents ?? lanes.size;
  return { agents, phases: model.stations.length, steps: graph?.steps.length ?? 0 };
}

/** Maximum number of rounds in the cycle; 0 if there are no cycles or the cycle has not yet completed. */
export function timelineRounds(model: WorkflowTimelineModel): number {
  let rounds = 0;
  for (const station of model.stations) {
    if (station.onLoop && station.rounds > rounds) rounds = station.rounds;
  }
  return rounds;
}

export function workflowRunStepCounts(run: WorkflowRunState): {
  settled: number;
  observed: number;
} {
  let settled = 0;
  for (const node of run.nodes) if (node.phase === "settled") settled += 1;
  return { observed: run.nodes.length, settled };
}

function count(format: FormatMessage, one: string, many: string, value: number): string {
  return format({ id: value === 1 ? one : many }, { count: value.toLocaleString() });
}

/**
 * Confirm the window header on the right shows only the number of stages—the step count
 * is visible on the timeline below, and duplicating it on the surface is just noise.
 */
export function workflowPhasesDetail(
  format: FormatMessage,
  model: WorkflowTimelineModel,
  graph: WorkflowCausalityGraphData | undefined,
): string {
  const counts = timelineCounts(model, graph);
  return count(
    format,
    "chat.toolCall.workflow.card.phase",
    "chat.toolCall.workflow.card.phases",
    counts.phases,
  );
}

/** The sub-agent part: the number of runs during the work, or the total count at the end (projected and static figures increase). */
function agentsPart(
  format: FormatMessage,
  model: WorkflowTimelineModel,
  run: WorkflowRunState | undefined,
): string {
  if (run !== undefined && (run.status === "pending" || run.status === "running")) {
    const working = run.actors.filter((actor) => actor.status === "running").length;
    return count(
      format,
      "chat.toolCall.workflow.card.agentWorking",
      "chat.toolCall.workflow.card.agentsWorking",
      working,
    );
  }
  const agents = Math.max(run?.actors.length ?? 0, timelineCounts(model, undefined).agents);
  return count(
    format,
    "chat.toolCall.workflow.card.agent",
    "chat.toolCall.workflow.card.agents",
    agents,
  );
}

/**
 * Details on the right side of the card table: **the number of phases and the number of sub-agents** (don't show the "step" on the card, just the
 * stage and sub-agent) as written / confirmed static figures; for a running work the number of sub-stages is unchanged, while the sub-agent count changes
 * The number of steps in a work (running) or the total number (finished) token; the number of products is no longer on the table—they remain in
 * the details of the running page (`workflowSummaryParts`).
 */
export function workflowHeaderDetail(
  format: FormatMessage,
  model: WorkflowTimelineModel,
  graph: WorkflowCausalityGraphData | undefined,
  run: WorkflowRunState | undefined,
  /**
   * Sub-agent model name (parsed, see subagent-model-label.ts): the detail row already says "many sub-agents", so the model name
   * follows it as the last part in the same light text—no chip, no prefix. Strength and standard lines are left to the tooltip.
   * When no model is specified, this section is absent.
   */
  subagentModelName?: string,
): string {
  const parts = [workflowPhasesDetail(format, model, graph), agentsPart(format, model, run)];
  if (subagentModelName !== undefined) {
    parts.push(subagentModelName);
  }
  return parts.join(" · ");
}

/**
 * The table detail + their tooltip, counted once: two cards (v4 old host operating card) must say the same word,
 * "Model is not added." tooltip contents are only this realization. The whole block is absent when it is not possible to build a timeline model.
 */
export function workflowCardDetail(
  format: FormatMessage,
  model: WorkflowTimelineModel | undefined,
  graph: WorkflowCausalityGraphData | undefined,
  run: WorkflowRunState | undefined,
  /** providerId → provider: if absent, return the bare modelId (never show the provider id). */
  providerName?: (providerId: string) => string | undefined,
): { detail: string; title?: string } | undefined {
  if (model === undefined) {
    return undefined;
  }
  const subagentModel = workflowSubagentModelCardLabel(run?.subagentModel, {
    formatMessage: format,
    ...(providerName === undefined ? {} : { providerName }),
  });
  return {
    detail: workflowHeaderDetail(format, model, graph, run, subagentModel?.name),
    ...(subagentModel === undefined ? {} : { title: subagentModel.title }),
  };
}

/**
 * The details page summarizes the run as: `1 agent working · 4/7 steps · 42,118 tokens · round 2`; the final variant
 * `3 agents · 11/11 steps · … · 3 rounds · 2 artifacts`. The return value is only a string; the UI renders it.
 * The final number is **products** (the `artifact.*` scripts delivered to the user as products), not `report` items: the Results area is
 * collapsed, so results no longer show on screen.
 * The chat card (tool card footer, rounding summary) no longer uses it—the card shows only the stage and sub-agent
 * (`workflowHeaderDetail`); this line remains only on detailed pages.
 */
export function workflowSummaryParts(
  format: FormatMessage,
  model: WorkflowTimelineModel,
  run: WorkflowRunState,
  options: {
    tokens?: boolean;
    /**
     * Sub-agent model display name (resolved via subagent-model-label.ts).
     * Rendered as the leading entry in the summary row.
     */
    subagentModelName?: string;
  } = {},
): string[] {
  const parts: string[] = [];
  if (options.subagentModelName !== undefined) {
    parts.push(
      format(
        { id: "chat.toolCall.workflow.run.subagentModel.label" },
        { model: options.subagentModelName },
      ),
    );
  }
  const active = run.status === "pending" || run.status === "running";
  if (active) {
    const working = run.actors.filter((actor) => actor.status === "running").length;
    parts.push(
      count(
        format,
        "chat.toolCall.workflow.card.agentWorking",
        "chat.toolCall.workflow.card.agentsWorking",
        working,
      ),
    );
  } else {
    const agents = Math.max(run.actors.length, timelineCounts(model, undefined).agents);
    parts.push(
      count(
        format,
        "chat.toolCall.workflow.card.agent",
        "chat.toolCall.workflow.card.agents",
        agents,
      ),
    );
  }
  const { observed, settled } = workflowRunStepCounts(run);
  parts.push(
    format({ id: "chat.toolCall.workflow.card.steps" }, { done: settled, total: observed }),
  );
  if (options.tokens !== false) {
    parts.push(
      format(
        { id: "chat.toolCall.workflow.card.tokens" },
        { count: run.usage.spentTokens.toLocaleString() },
      ),
    );
  }
  const rounds = timelineRounds(model);
  if (rounds >= 2) {
    parts.push(
      active
        ? format({ id: "chat.toolCall.workflow.card.round" }, { count: rounds })
        : format({ id: "chat.toolCall.workflow.card.rounds" }, { count: rounds }),
    );
  }
  const artifacts = run.artifacts?.length ?? 0;
  if (artifacts > 0) {
    parts.push(
      count(
        format,
        "chat.toolCall.workflow.card.artifact",
        "chat.toolCall.workflow.card.artifacts",
        artifacts,
      ),
    );
  }
  return parts;
}
