// ============================================================
// Reading the **task and progress** of a single ask: the `instructionsHead` of `node-queued` + the three numbers of `node-progress`
// ============================================================
// Lives in the reducer rather than the main document, for the same reason as workflow-runs-phases.ts: the main document's max-lines gate.
//
// These keys answer a question that otherwise cannot be answered: a single ask can be `executing` for 10 minutes on screen
// "It's a long life and then it's dead." `turn` / `toolCalls` / `lastTool` — this is the line,
// `instructionsHead` answers: "What was this subagent sent to do?"
//
// Two easy structural facts:
//   1. Each `node-*` event in a section **fully reconstructs** the node object (only kind / actor ref / phaseName depend on
//      previousNode), so these four keys must be carried explicitly — otherwise the next `node-progress`
//      The lifecycle event has cleaned up the counters that just dropped.
//   2. An ask's **birth** involves two events: `node-queued`, and one sent directly during replay
//      `node-settled { cached: true }` (the node is not queued; it is a birth event — same as the main document
//      phaseName) is the same point (the same site); resume rebuilds the queue as an entirely new occurrence
//      ask; the rounds are re-numbered from 1, and the cache lifecycle settlement did not run at all — **the birth event wipes out** the three from the previous lifecycle
//      count, not inherit them — inheriting would make a node that isn't advancing a step in this world show "round 9, tool 40"
//      calls, which is precisely what resetting progress metrics on cache settlement eliminates.

import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunNode,
  type WorkflowRunNodeLastTool,
  type WorkflowRunState,
} from "./workflow-runs.js";

/** once ask The task and progress reading numbers, that is, the four keys that this module is responsible. */
type NodeProgressFields = Pick<
  WorkflowRunNode,
  "instructionsHead" | "turn" | "toolCalls" | "lastTool"
>;

/**
 * The life cycle (`node-queued` … `node-settled`)The value of these four keys.
 *
 * Three numbers are only carried forward (by {@link reduceNodeProgress} to write), **two births are empty** — see the document head
 * The second 2 The article.`instructionsHead` only when `node-queued` The load arrived at that moment instructions The original author,
 * The engine ends driver Added later), the rest of the events take forward.
 *
 * Summary of tasks and three numbers on the cache life settlement**Deliberately unsynchronized**: It is the end of the cache by entering the hash, so that ask of
 * The instructions are the same as the previous life by letter, and the inheritance summary is the same thing; and the number is described once**This world did not happen**of implementation.
 * Again queue Even the summary also recognizes only the new load: it is a new instructions that may be amended.
 */
export function carryNodeProgress(
  eventType: string,
  payload: Record<string, unknown>,
  previousNode: WorkflowRunNode | undefined,
): Partial<NodeProgressFields> {
  const requeued = eventType === "node-queued";
  const born = requeued || (eventType === "node-settled" && payload.cached === true);
  const carried = born ? undefined : previousNode;
  const head = boundedText(
    payload.instructionsHead,
    WORKFLOW_RUNS_LIMITS.maxInstructionsHeadLength,
  );
  const instructionsHead = requeued ? head : (head ?? previousNode?.instructionsHead);
  return {
    ...(instructionsHead === undefined ? {} : { instructionsHead }),
    ...(carried?.turn === undefined ? {} : { turn: carried.turn }),
    ...(carried?.toolCalls === undefined ? {} : { toolCalls: carried.toolCalls }),
    ...(carried?.lastTool === undefined ? {} : { lastTool: carried.lastTool }),
  };
}

/**
 * `node-progress` The number of readings that has been analyzed has fallen**already on the table**on that point.
 *
 * **Just move these three keys** — not changing position, not counting, not moving actor state: a round analysis is not a life cycle jumping,
 * The position remains `node-executing` / `node-waiting` There are no examples in the table (to touch the bound was rejected,
 * Progress earlier than it `node-queued`)The whole article is ignored, not built articles, with other nodes of events on the unknown instances of the family.
 *
 * Individual fields not read**Keep the known value**Instead of removing: a single report toolCalls Events should not allow the number of rounds to disappear.
 * Writing is**The latter covered**Not taking max (and `phases[].rounds` Instead, the reason to see the document 2 The article.
 */
/**
 * Timing carried by every lifecycle event of a node: `startedAt` is set by the birth event (and
 * kept afterwards), `endedAt` by `node-settled`. `at` is the projection's event time; without it
 * (old journals, mirrors that do not stamp events) the fields stay absent. `tokens` follows the
 * progress rule: the birth event clears it, later lifecycle events carry it.
 */
export function carryNodeTiming(
  eventType: string,
  payload: Record<string, unknown>,
  previousNode: WorkflowRunNode | undefined,
  at: number | undefined,
): Partial<Pick<WorkflowRunNode, "startedAt" | "endedAt" | "tokens">> {
  const born = eventType === "node-queued" || (eventType === "node-settled" && payload.cached === true);
  const carried = born ? undefined : previousNode;
  const startedAt = born ? at : (carried?.startedAt ?? at);
  const settling = eventType === "node-settled";
  const endedAt = settling ? at : undefined;
  return {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(carried?.tokens === undefined ? {} : { tokens: carried.tokens }),
  };
}

/**
 * `usage-updated`: the run total, and, when the engine names the ask that spent `tokens` this
 * round, those tokens added to that node (additive; older journals name no ask).
 */
export function reduceUsageUpdated(
  run: WorkflowRunState,
  spentTokens: number,
  payload: Record<string, unknown>,
): WorkflowRunState {
  const updated = { ...run, usage: { ...run.usage, spentTokens } };
  const tokens = payload.tokens;
  const instance = payload.instance;
  if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens <= 0) return updated;
  if (typeof instance !== "object" || instance === null) return updated;
  const { siteId, ordinal } = instance as { siteId?: unknown; ordinal?: unknown };
  if (typeof siteId !== "string" || typeof ordinal !== "number") return updated;
  const index = updated.nodes.findIndex((node) => node.siteId === siteId && node.ordinal === ordinal);
  if (index < 0) return updated;
  const node = updated.nodes[index]!;
  const nodes = [...updated.nodes];
  nodes[index] = { ...node, tokens: (node.tokens ?? 0) + tokens };
  return { ...updated, nodes };
}

export function reduceNodeProgress(
  run: WorkflowRunState,
  ref: { siteId: string; ordinal: number },
  payload: Record<string, unknown>,
): WorkflowRunState {
  const index = run.nodes.findIndex(
    (node) => node.siteId === ref.siteId && node.ordinal === ref.ordinal,
  );
  if (index < 0) return run;
  const node = run.nodes[index]!;
  const turn = readPositiveInt(payload.turn) ?? node.turn;
  const toolCalls = readNonNegativeInt(payload.toolCalls) ?? node.toolCalls;
  const lastTool = readLastTool(payload.lastTool) ?? node.lastTool;
  const nodes = [...run.nodes];
  nodes[index] = {
    ...node,
    ...(turn === undefined ? {} : { turn }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(lastTool === undefined ? {} : { lastTool }),
  };
  return { ...run, nodes };
}

/** The round is 1 The number is: No 0 The round of this, 0 / The small number / NaN It is not read to be processed. */
function readPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Tool call count may be 0; zero calls is a valid progress state, not missing data. */
function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** Validates lastTool entry; requires a non-empty name property. */
function readLastTool(value: unknown): WorkflowRunNodeLastTool | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = boundedText(record.name, WORKFLOW_RUNS_LIMITS.maxLastToolNameLength);
  if (name === undefined) return undefined;
  const target = boundedText(record.target, WORKFLOW_RUNS_LIMITS.maxLastToolTargetLength);
  return { name, ...(target === undefined ? {} : { target }) };
}

/**
 * Press the line upper bound cut, the empty string is processed by absence.
 *
 * The production side has been cut again (the engine `INSTRUCTIONS_HEAD_MAX_CHARS` / `LAST_TOOL_TARGET_MAX_CHARS`),
 * This is the second gate, and `boundedActorName` / `boundedPhaseName` Related Topics: Over-the-country characters will allow the father to meet
 * Each of the subjects was rejected. **Directly cut, not missing** —
 * The summary was originally a head, rewrite the label is rendering side, the agreement is only guaranteed legal.
 */
function boundedText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.slice(0, limit);
  return text.length > 0 ? text : undefined;
}
