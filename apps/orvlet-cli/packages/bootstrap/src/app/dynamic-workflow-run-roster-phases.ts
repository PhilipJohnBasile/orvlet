// ============================================================
// The situation is close**Stage Table**: Site of Declaration + The site passed
// ============================================================
// The name and location read run The same panel is the same
// The state (`run.phaseNames` / `run.phases` / `run.currentPhase` / `run.nodes`), The moment to read is
// The event index — the division of work on both sides matches the header of roster-events.ts.
//
// Why Node counting uses **the protocol state** rather than the journal's node rows: the stage coordinate (`phaseName`) only exists in the protocol state.
// Up (the engine only touches the birth event, and the row has no such column); joining it will only match a node that cannot be put into the assignment state.
// lost; and the queued nodes whose protocol state is still **not yet landed** are exactly the "few running" in the current stage.

import type { DynamicWorkflowRunPhaseView } from "@orvlet/contracts";
import type { WorkflowRunNode, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import type { RosterEventIndex } from "./dynamic-workflow-run-roster-events.js";

/** world-read / world-run nodes are excluded from the query and note: `kind` only exists on the birth event, so its absence is unknown. */
const WORLD_NODE_KIND = "world-read";

/**
 * Phase table: the declared phases in declaration order, followed by those "present but not declared" (in first-entry order).
 *
 * **When the script declares none and none has entered, the whole returns undefined**: only then does the run have no such phases;
 * returning an empty array would read as "the phase table is empty", which is a different statement.
 */
export function buildPhaseViews(input: {
  run: WorkflowRunState | undefined;
  index: RosterEventIndex;
  terminal: boolean;
}): DynamicWorkflowRunPhaseView[] | undefined {
  const { run, index, terminal } = input;
  const declared = run?.phaseNames ?? [];
  const entered = run?.phases ?? [];
  if (declared.length === 0 && entered.length === 0) return undefined;

  const names = [...declared];
  const seen = new Set(declared);
  for (const phase of entered) {
    if (seen.has(phase.name)) continue;
    seen.add(phase.name);
    names.push(phase.name);
  }

  const nodes = run?.nodes ?? [];
  return names.map((name) => {
    const rounds = entered.find((phase) => phase.name === name)?.rounds ?? 0;
    const owned = nodes.filter((node) => node.phaseName === name);
    const settled = owned.filter((node) => node.phase === "settled").length;
    const running = owned.length - settled;
    const trace = index.phases.get(name);
    return {
      name,
      state: phaseStateOf({ rounds, terminal, owned, isCurrent: run?.currentPhase === name }),
      rounds,
      nodesSettled: settled,
      nodesRunning: running,
      ...(trace?.enteredAt === undefined ? {} : { enteredAt: trace.enteredAt }),
      ...(trace?.exitedAt === undefined ? {} : { exitedAt: trace.exitedAt }),
    };
  });
}

/**
 * A phase state (see the four values of `DynamicWorkflowRunPhaseState`).
 *
 * `unfinished` **is only established when the run ends**: while the run is still alive, a non-current phase in flight is a parallel branch,
 * normal, not bad — some are flying, and `nodesRunning` is already true.
 */
function phaseStateOf(input: {
  rounds: number;
  terminal: boolean;
  owned: readonly WorkflowRunNode[];
  isCurrent: boolean;
}): DynamicWorkflowRunPhaseView["state"] {
  const { rounds, terminal, owned, isCurrent } = input;
  if (rounds === 0) return "ahead";
  if (terminal) {
    const leftover = owned.some(
      (node) => node.phase !== "settled" && node.kind !== WORLD_NODE_KIND,
    );
    return leftover ? "unfinished" : "done";
  }
  return isCurrent ? "current" : "done";
}
