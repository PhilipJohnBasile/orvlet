// ============================================================
// Dynamic Workflow Run **overview**: stage / child agents / health
// ============================================================
// `getRunDetail` was only counted, never written.
// The log gap: unable to answer three things the model really needs to ask — where the run is going, what every subagent is doing right now, and whether it is still moving?
// This module is the source of those three, and **only the source** — pure, not touching the journal, not touching the registry, not reading the clock:
// Events, nodes, actor conditions, and `now` are all supplied by the caller.
//
// Why keep it pure: the rules for these three sets of fields (state-word judgment order, absence reading, the single source of time) are dense,
// easy to get wrong, and their counting side (SQLite journal + engine registry) is expensive to test. Separating the rules from the counting,
// the rules can be verified with a hand-built event and a single line, while the counting needs only one integration test to prove the wiring.
//
// Division: events are scanned in -roster-events.ts, the phase table is in -roster-phases.ts, and the list is in
// -roster-subagents.ts (each document's header states its own counting discipline; this document covers the public contracts, health surfaces and layout.

import type {
  DynamicWorkflowRunHealth,
  DynamicWorkflowRunLifecycleStatus,
  DynamicWorkflowRunPendingQuestion,
  DynamicWorkflowRunPhaseView,
  DynamicWorkflowRunSubagentView,
} from "@orvlet/contracts";
import type { ActorRecord, NodeRecord, StoredEvent } from "@orvlet/dynamic-workflow";
import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { TERMINAL_RUN_STATUSES } from "./dynamic-workflow-run-observation.js";
import {
  indexRosterEvents,
  instanceKey,
  type RosterEventIndex,
} from "./dynamic-workflow-run-roster-events.js";
import { buildPhaseViews } from "./dynamic-workflow-run-roster-phases.js";
import { buildSubagentViews, NODE_ROW_RUNNING } from "./dynamic-workflow-run-roster-subagents.js";

/** Query the node's `kind`. Only a few failure cases matter here: a world-read failure is not a "subagent attached". */
const ASK_NODE_KIND = "ask";

/** The count of cases is included. */
interface WorkflowRunRosterInput {
  /**
   * The status contract for this run (the journal events replayed through the same panel reducer give the result).
   * A run with no events (registry gap) is `undefined`: at that point the table is absent and the roster is empty.
   */
  run: WorkflowRunState | undefined;
  /** this run of all journal The incident, sequence Updated time**The only**The source. */
  events: readonly StoredEvent[];
  /** `journal.listNodes(runId)`. Contributing to the state and `stats`, There is no time line. */
  nodes: readonly NodeRecord[];
  /** `journal.listActors(runId)`. The list of flowers itself. */
  actors: readonly ActorRecord[];
  /** run The life cycle state, the equivalent given to the detail (final and non-reformed half of the state word). */
  status: DynamicWorkflowRunLifecycleStatus;
  /**
   * Stay in this moment run The problem;**`undefined` This time I read no stops**(run in another process
   * by name, at this time `health.pendingQuestionsKnown` Fake and no sub-agent will be reported `parked`.
   * The empty number group is, on the contrary, a definite phrase “no one is waiting.”
   */
  pendingQuestions?: readonly DynamicWorkflowRunPendingQuestion[];
  /** This time of reading is only for the time of the event**Up by**(see -roster-events.ts of `timeOf`). */
  now: number;
}

/** The circumstances are closed: the details are opened directly to these three keys. */
interface WorkflowRunRoster {
  phases?: DynamicWorkflowRunPhaseView[];
  subagents: DynamicWorkflowRunSubagentView[];
  health: DynamicWorkflowRunHealth;
}

/** from one time getRunDetail The facts that we have read are the facts. */
export function buildWorkflowRunRoster(input: WorkflowRunRosterInput): WorkflowRunRoster {
  const { run, events, nodes, actors, status, pendingQuestions, now } = input;
  const terminal = TERMINAL_RUN_STATUSES.has(status);
  const index = indexRosterEvents(events, now);
  const phases = buildPhaseViews({ run, index, terminal });
  return {
    ...(phases === undefined ? {} : { phases }),
    subagents: buildSubagentViews({
      actors,
      nodes,
      run,
      index,
      terminal,
      ...(pendingQuestions === undefined ? {} : { pendingQuestions }),
    }),
    health: buildHealth({ run, nodes, index, terminal, pendingQuestions }),
  };
}

/** run The whole is still not moving (see) `DynamicWorkflowRunHealth`). */
function buildHealth(input: {
  run: WorkflowRunState | undefined;
  nodes: readonly NodeRecord[];
  index: RosterEventIndex;
  terminal: boolean;
  pendingQuestions?: readonly DynamicWorkflowRunPendingQuestion[];
}): DynamicWorkflowRunHealth {
  const { run, nodes, index, terminal, pendingQuestions } = input;
  // The final run The remains are: run “When I’m alive, there’s a sign running"It works normally.
  const leftoverRunning = terminal
    ? nodes.filter((node) => node.status === NODE_ROW_RUNNING).length
    : 0;
  return {
    ...(index.lastProgressAt === undefined ? {} : { lastProgressAt: index.lastProgressAt }),
    ...(index.stalledSince === undefined ? {} : { stalledSince: index.stalledSince }),
    ...concurrencyField(run, index),
    consecutiveFailures: countTrailingFailures(nodes, index),
    cachedSteps: index.settlements.filter((settlement) => settlement.cached).length,
    ...(leftoverRunning === 0 ? {} : { leftoverRunning }),
    pendingQuestionsKnown: pendingQuestions !== undefined,
  };
}

/**
 * and the form is as follows.
 *
 * `cap` is the **this run's own** upper bound: the number the user set, or the local ceiling if unset.
 * `effective` is the number of governors currently actually released, i.e. again taking the minimum with the shared gate.
 *
 * **only present when `effective < cap`**, consistent with `maxConcurrency`'s same absence rule: a run that fills itself
 * does not mean the ceiling `cap` is wrong — a run with `max_concurrency: 3` on
 * a six-core machine will always show "3/6"; it looks limited, yet it is running at the user's own cap.
 */
function concurrencyField(
  run: WorkflowRunState | undefined,
  index: RosterEventIndex,
): Pick<DynamicWorkflowRunHealth, "concurrency"> {
  const concurrency = run?.concurrency;
  if (concurrency === undefined) return {};
  const cap = concurrency.limit ?? concurrency.ceiling;
  const effective = Math.min(concurrency.cap, cap);
  if (effective >= cap) return {};
  return {
    concurrency: {
      effective,
      cap,
      ...(index.concurrencyReason === undefined ? {} : { reason: index.concurrencyReason }),
      ...(index.concurrencySince === undefined ? {} : { since: index.concurrencySince }),
    },
  };
}

/**
 * according to the order**The end continues**Failed ask Number: Hanging 3 Next and later dispersed 3 There are two different situations,
 * The first one says the next one will also be hanging mostly ask — world-read failure is a matter of script, not a subagent falling.
 * `cancelled` The success is like the failure to break down: being cancelled is not failure.
 */
function countTrailingFailures(nodes: readonly NodeRecord[], index: RosterEventIndex): number {
  const askKeys = new Set(
    nodes
      .filter((node) => node.kind === ASK_NODE_KIND)
      .map((node) => instanceKey(node.siteId, node.ordinal)),
  );
  let failures = 0;
  for (let position = index.settlements.length - 1; position >= 0; position -= 1) {
    const settlement = index.settlements[position]!;
    if (!askKeys.has(settlement.key)) continue;
    if (settlement.outcome !== "failed") break;
    failures += 1;
  }
  return failures;
}
