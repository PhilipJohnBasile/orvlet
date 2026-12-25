// ============================================================
// workflowRuns pure agreement: one dwf progress event → the new workflowRuns state
// ============================================================
// Lives together with workflow-runs.ts (state schema), because they are two halves of the same vocabulary: the schema says "what the state looks like",
// and here it says "how do events drive it up?". The agreement must be settled as one: whether during the long bootstrap of the v4 product-projection by RY,
// while the TUI needs to be in the same state —
// It is factored out to keep the **single clock** principle (workflow-runs.ts): the project and the TUI mirror must not each be assigned their own.
//
// This module is a pure function: no Date.now, no random, no I/O. The projected **impure part** (the identity gate,
// the recordDynamicWorkflowRunProgress link, cold hydration to classify, the state.updated snapshot remains bootstrap.
//
// Dependency direction: contracts → shared. The **structured definition** of event types goes here; no import from contracts.
// DynamicWorkflowRunProgressPayload; bootstrap The side to contracts There are boundaries payload given to
// WorkflowRunProgressEnvelope, The assigned value itself is a compilation time gate that is not drifting in both shapes.
//
// Three from the engine Boundary C of**Structural**The fact is that it is worth knowing before reading the code, otherwise the following will be like the bottom:
//   1. The nod position is the incident actually issued by the engine: queued/dispatched/executing/waiting/repairing/nudged/settled.
//      `executing` / `waiting` is driver The observation:
//      The model request was actually issued / in the process level of waiting or escaping; both in the dispatched Then back to exchange.
//   2. resume The short road to the end**Directly issued node-settled**, without node-queued (engine.ts),
//      while `kind` only when queued to carry — therefore node.kind it
//      is missing, not discharge.
//   3. run The level of use:`usage-updated` Directly carrying flowers token the total amount;
//      `nodesUsed` by `node-dispatched` the number of first phase jumping (the same instance reboot is not repeated counting),
//      There is no upper limit to be recounted, nor is it necessary.

import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunActor,
  type WorkflowRunNode,
  type WorkflowRunPendingQuestion,
  type WorkflowRunReport,
  type WorkflowRunState,
  type WorkflowRunsState,
} from "./workflow-runs.js";

import { serializeWorkflowArtifact } from "./workflow-artifact.js";
import {
  countTaggedReport,
  upsertBoundedByArtifactId,
  workflowArtifactSummary,
} from "./workflow-runs-artifacts.js";
import { reduceConcurrencyChanged, withoutCooldown } from "./workflow-runs-concurrency.js";
import { readRunIdField, readWorkflowRunStopReason } from "./workflow-runs-lineage.js";
import { carryNodeProgress, carryNodeTiming, reduceNodeProgress, reduceUsageUpdated } from "./workflow-runs-node-progress.js";
import { reducePhaseEntered, reduceRunLaunched } from "./workflow-runs-phases.js";
import { reduceRunStarted } from "./workflow-runs-started.js";

/**
 * The Node Event → Not to place `eventType.slice("node-".length)`(The name of the event is exactly the name of the site), change the display table
 * It is to allow the reader to see all the nodes of the event with which one of them falls to which position, in the future, the event is not added by the character series cuts to the luck.
 */
const NODE_EVENT_PHASE: Readonly<Record<string, WorkflowRunNode["phase"]>> = {
  "node-queued": "queued",
  "node-dispatched": "dispatched",
  "node-executing": "executing",
  "node-waiting": "waiting",
  "node-repairing": "repairing",
  "node-nudged": "nudged",
  "node-settled": "settled",
};

/**
 * A single workflow run event's **structured** fields; similar to the contract's
 * `DynamicWorkflowRunProgressPayload`, but here everything may be missing: this module does not do schema validation,
 * instead it handles insufficient input on a "assign what you can" basis (missing `runId` / `eventType` makes the whole thing invalid).
 *
 * `actorSessionId` is a field the run service attaches **outside** the payload
 * (see `toProgressPayload` in dynamic-workflow-run-launch.ts): a generated actor
 * session id. It is not an engine-observable fact, but the downstream can only rebuild a contract on its own.
 */
export interface WorkflowRunProgressEnvelope {
  runId?: string;
  toolCallId?: string;
  sequence?: number;
  eventType?: string;
  payload?: Record<string, unknown>;
  actorSessionId?: string;
  /** Event time in milliseconds, stamped by the projection (this module has no clock). */
  at?: number;
}

/**
 * Take a progress event `workflowRuns` The state key.
 *
 * return `null` stated**No change in language**: Invalidity of the event (deficiency) runId / eventType), After the same incident
 * The content is the same by bits. The calling party does not make this
 * decision `state.updated` / not to clean UI — revision there is only true
 * Changes to the upper (and not to the rest) revision).
 *
 * `previous` The absence is equal to the emptiness `{ revision: 0, runs: [] }`.
 */
export function reduceWorkflowRunsState(
  previous: WorkflowRunsState | undefined,
  envelope: WorkflowRunProgressEnvelope,
): WorkflowRunsState | null {
  const runId = envelope.runId;
  if (!runId || typeof envelope.eventType !== "string") return null;
  const sequence = typeof envelope.sequence === "number" ? envelope.sequence : 0;
  const payload = isPlainRecord(envelope.payload) ? envelope.payload : {};

  const prior: WorkflowRunsState = previous ?? { revision: 0, runs: [] };
  const existing = prior.runs.find((run) => run.runId === runId);
  const base: WorkflowRunState = existing ?? {
    runId,
    ...(envelope.toolCallId ? { toolCallId: envelope.toolCallId } : {}),
    status: "pending",
    usage: { spentTokens: 0, nodesUsed: 0 },
    actors: [],
    nodes: [],
    lastEventSequence: sequence,
  };

  const next = applyWorkflowRunEvent(base, envelope.eventType, payload, {
    ...(envelope.actorSessionId === undefined ? {} : { actorSessionId: envelope.actorSessionId }),
    ...(envelope.toolCallId === undefined ? {} : { toolCallId: envelope.toolCallId }),
    ...(typeof envelope.at === "number" && Number.isFinite(envelope.at) && envelope.at >= 0
      ? { at: Math.floor(envelope.at) }
      : {}),
    // Single: Late to arrive/The re-installed event will not pull the water level back.
    sequence: Math.max(base.lastEventSequence, sequence),
  });

  // No change in language delta (The same incident is not re-established revision).
  if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(next)) return null;

  const runs = existing
    ? prior.runs.map((run) => (run.runId === runId ? next : run))
    : [...prior.runs, next];
  // Recently ~8 The oldest, the oldest, and the finalest run The full fact remains journal (Details of the event journal query is possible).
  const bounded =
    runs.length > WORKFLOW_RUNS_LIMITS.maxRuns
      ? runs.slice(runs.length - WORKFLOW_RUNS_LIMITS.maxRuns)
      : runs;
  return { revision: prior.revision + 1, runs: bounded };
}

function applyWorkflowRunEvent(
  base: WorkflowRunState,
  eventType: string,
  payload: Record<string, unknown>,
  derived: {
    actorSessionId?: string;
    toolCallId?: string;
    at?: number;
    sequence: number;
  },
): WorkflowRunState {
  const run: WorkflowRunState = {
    ...base,
    ...(derived.toolCallId && !base.toolCallId ? { toolCallId: derived.toolCallId } : {}),
    lastEventSequence: derived.sequence,
  };

  switch (eventType) {
    /**
     * run-started: Back to running, The amount of use to zero, remove the previous life’s accounting shade, and record the book run their own boundaries.
     * Rules in the family workflow-runs-started.ts (resume The height of the arm is worth a whole document head).
     */
    case "run-started":
      return reduceRunStarted(run, payload);
    case "actor-created": {
      const ref = workflowInstanceRef(payload.actor);
      if (!ref) return run;
      const name = boundedActorName(nonEmptyString(payload.name));
      // Name of the birth stage:`actor-created` is actor The birth event, click here only,
      // No subsequent event can be carried or rewrite it.
      const phaseName = boundedPhaseName(nonEmptyString(payload.phaseName));
      const actor: WorkflowRunActor = {
        siteId: ref.siteId,
        ordinal: ref.ordinal,
        ...(name ? { name } : {}),
        ...(derived.actorSessionId ? { sessionId: derived.actorSessionId } : {}),
        ...(phaseName === undefined ? {} : { phaseName }),
        // The value: immediately after withDerivedWorkflowActorStatuses It will be in the nodes and run The final recount.
        status: "waiting",
      };
      const upserted = upsertBoundedByInstance(run.actors, actor, WORKFLOW_RUNS_LIMITS.maxActors);
      return withDerivedWorkflowActorStatuses({
        ...run,
        actors: upserted.list,
        ...(upserted.truncated || run.truncated ? { truncated: true } : {}),
      });
    }
    case "node-queued":
    case "node-dispatched":
    case "node-executing":
    case "node-waiting":
    case "node-repairing":
    case "node-nudged":
    case "node-settled": {
      const ref = workflowInstanceRef(payload.instance);
      if (!ref) return run;
      const phase = NODE_EVENT_PHASE[eventType]!;
      const previousNode = run.nodes.find(
        (node) => node.siteId === ref.siteId && node.ordinal === ref.ordinal,
      );
      const actorRef = workflowInstanceRef(payload.actor);
      const kind =
        payload.kind === "ask" || payload.kind === "world-read" ? payload.kind : previousNode?.kind;
      // Name of the birth stage: the engine only touches on the birth event
      // — `node-queued`, and replay in the fate
      // Directly sent `node-settled { cached: true }`(The nodes are not queued, It is the birth event. the rest
      // `node-*` Not carrying, carrying forward, with above kind / actorSiteId The same precedent.
      const phaseName =
        boundedPhaseName(nonEmptyString(payload.phaseName)) ?? previousNode?.phaseName;
      const node: WorkflowRunNode = {
        siteId: ref.siteId,
        ordinal: ref.ordinal,
        ...(kind === undefined ? {} : { kind }),
        phase,
        ...(payload.outcome === "ok" ||
        payload.outcome === "failed" ||
        payload.outcome === "cancelled"
          ? { outcome: payload.outcome }
          : {}),
        ...(payload.cached === true ? { cached: true } : {}),
        ...(actorRef
          ? { actorSiteId: actorRef.siteId, actorOrdinal: actorRef.ordinal }
          : previousNode?.actorSiteId !== undefined
            ? { actorSiteId: previousNode.actorSiteId, actorOrdinal: previousNode.actorOrdinal }
            : {}),
        ...(phaseName === undefined ? {} : { phaseName }),
        // Summary of the task and progress: node-queued The load and the rest of the events are carried forward, and the birth events are removed from the number of the previous life.
        // Rules in the family workflow-runs-node-progress.ts (It also tells me why it should be clearly carried).
        ...carryNodeProgress(eventType, payload, previousNode),
        ...carryNodeTiming(eventType, payload, previousNode, derived.at),
      };
      const upsertedNodes = upsertBoundedByInstance(run.nodes, node, WORKFLOW_RUNS_LIMITS.maxNodes);
      // Number of steps: an example**first**Repeat the same one. reboot the same one node-dispatched when previousNode has been
      // After `dispatched`, no more counting — the dispatch must be swallowed, and so on (the top layer compares bits to judge "no change").
      // The rejected examples are not found previousNode, Number of steps: The number of steps is run Facts are not restricted by the display community.
      const firstDispatch =
        eventType === "node-dispatched" &&
        (previousNode === undefined || previousNode.phase === "queued");
      return withDerivedWorkflowActorStatuses({
        ...run,
        ...(firstDispatch ? { usage: { ...run.usage, nodesUsed: run.usage.nodesUsed + 1 } } : {}),
        nodes: upsertedNodes.list,
        ...(upsertedNodes.truncated || run.truncated ? { truncated: true } : {}),
      });
    }
    /**
     * node-progress: once ask A round of analysis has been completed driver Every one has been analyzed by one round).
     *
     * **Not a life cycle event**: It does not fall, does not count, does not move actor The state, just write three readings on that nod.
     * So it was intentionally not the group above case And not to enter NODE_EVENT_PHASE The rules are in
     * workflow-runs-node-progress.ts.
     */
    case "node-progress": {
      const ref = workflowInstanceRef(payload.instance);
      if (!ref) return run;
      return reduceNodeProgress(run, ref, payload);
    }
    /**
     * report: The script `report(item)` A gradual product delivered (detal page) Results Data sources of the area).
     *
     * It is**Don’t touch it `nodes[]`**: report no node-queued/node-settled The life cycle, counting in will give
     * A reporting workflow is low (compact card and task list) `settled/observed` Reading is nodes),
     * It will also overlap an instance that has no order meaning into the
     * state actor state — it is not some
     * actor in motion proof.
     */
    case "report": {
      const ref = workflowInstanceRef(payload.instance);
      if (!ref) return run;
      // `report(item, artifactId)` the second argument: which preset dashboard receives this entry. When absent, use the ordinary report, The whole number below does not go.
      const artifactId = nonEmptyString(payload.artifactId);
      const report: WorkflowRunReport = {
        siteId: ref.siteId,
        ordinal: ref.ordinal,
        preview: workflowReportPreview(payload.item),
        ...(artifactId === undefined ? {} : { artifactId }),
      };
      const existingReports = run.reports ?? [];
      // The number of key and reports Table of**The same**: (siteId, ordinal). must be in upsert **beforehand**The judgment,
      // otherwise upsert Everything is finished"has existed". See below countTaggedReport Why this judgment is in touch?
      // After that, it will be disconnected, and why that disconnection in the direction is safe.
      const firstSighting = !existingReports.some(
        (item) => item.siteId === ref.siteId && item.ordinal === ref.ordinal,
      );
      // by (siteId, ordinal) upsert: The script replay Every time report The calls will be running again (the engine is on the same key)
      // The silence jumped over the time that was recorded), so the same instance must fall into the same line rather than two lines
      // actors/nodes Relationships: rejecting new articles, already updated articles as usual, the transfrontal facts remain journal and R.
      const upserted = upsertBoundedByInstance(
        existingReports,
        report,
        WORKFLOW_RUNS_LIMITS.maxReports,
      );
      // Articles with label**Still in reports**: One trail is a set of upper boundaries, the label is just more than one place to go, not a shift.
      const counted =
        artifactId !== undefined && firstSighting
          ? countTaggedReport(run.artifacts, artifactId)
          : run.artifacts;
      return {
        ...run,
        reports: upserted.list,
        ...(counted === undefined ? {} : { artifacts: counted }),
        ...(upserted.truncated || run.truncated ? { truncated: true } : {}),
      };
    }

    /**
     * artifact-published: Script publishes a user-facing artifact via artifact.*
     * or declares a preset marker.
     *
     * Terminology note: user-facing artifacts are distinct from internal engine artifacts.
     * See workflow-artifacts.ts.
     *
     * Artifact publishing does not modify nodes[] or actor state, as artifacts
     * are not execution nodes and do not consume step counts.
     *
     * Keyed by artifact ID: republishing with the same ID updates the artifact version.
     */
    case "artifact-published": {
      const summary = workflowArtifactSummary(payload.artifact);
      if (summary === undefined) return run;
      const upserted = upsertBoundedByArtifactId(
        run.artifacts ?? [],
        summary,
        WORKFLOW_RUNS_LIMITS.maxArtifacts,
      );
      return {
        ...run,
        artifacts: upserted.list,
        ...(upserted.truncated || run.truncated ? { truncated: true } : {}),
      };
    }

    /**
     * artifact-failed: One content product was rejected (the document was not published) / Beyond the border / Over the limit / store The absence).
     *
     * **Do not deliberately change any situation.** Failed publication is unrecognized id, Not recognizing the type, not accounting for the version number
     * (only completed Accept these, otherwise live The path will be recognized resume The way is not recognized, two accounts).
     * There is no place here upsert A thing: to put a product that has never existed"The failure card", The user will see one thing
     * There is no delivery, and the script is probably already catch Stay it, let the subsidiary supplement re-publish successfully.
     *
     * The reader of this event is**The Event Diary**(Details of the audit page journal Read the page, not subject to this agreement). here
     * clearly listed case Not to fall default, It is to give"Not changing state"One is**Read the judgment**,
     * Not a scratched branch.
     */
    case "artifact-failed":
      return run;
    case "usage-updated": {
      // The incident directly carries the total amount spent (the engine is in emit Previous post Written dwf_run.spent_tokens); The absence is to keep known values.
      if (typeof payload.spentTokens !== "number") return run;
      return reduceUsageUpdated(run, payload.spentTokens, payload);
    }
    /**
     * escalation: a actor Upgrade the blocking problem to the main agent and stop at your own time ask Waiting for the answer.
     *
     * and report as well**Not touching `nodes[]` and actor state**: No upgrades node Cycle of life, no number of steps
     * (It is not the work amount, and report the same exemption doctrine).
     * It should also not ask questions actor to turn idle —
     * that actor of ask Still is dispatched The state is derived from the node position, here a word is not changed.
     *
     * The key is `qid` not a site example: upgrade no site the identity.
     * Upsert (and not push) remove the natural cranes —
     * The same one raised The event again gets the same table by byte, the top of the JSON More than immediately back null.
     */
    case "escalation-raised": {
      const qid = nonEmptyString(payload.qid);
      const question = nonEmptyString(payload.question);
      // qid It is identity, question It is the whole reason for this record to exist; the absence is not to show, but to raise the water level.
      if (qid === undefined || question === undefined) return run;
      // actor ref Not to read**No**It is the identity: the identity is qid, actor Only for a deficiency ref the
      // Hiding the problem simply destroys the only underlying value of "a carved problem must be seen" (the rendering side has another underlying label).
      const actorRef = workflowInstanceRef(payload.actor);
      const actorName = boundedActorName(nonEmptyString(payload.actorName));
      const context = nonEmptyString(payload.context);
      // Question moments can only be carried by the event: this module has no clock (the purity of the file head is agreed). the event side must be filled, but old journal
      // The event that is re-established may not be there — the entire field
      // does not fall when the absence, and the rendering side does not show
      // long waiting time.
      const askedAt =
        typeof payload.askedAt === "number" && Number.isFinite(payload.askedAt)
          ? payload.askedAt
          : undefined;
      const pending: WorkflowRunPendingQuestion = {
        qid,
        ...(actorRef ? { actorSiteId: actorRef.siteId, actorOrdinal: actorRef.ordinal } : {}),
        ...(actorName === undefined ? {} : { actorName }),
        question: boundedQuestionText(question),
        ...(context === undefined ? {} : { context: boundedQuestionText(context) }),
        ...(askedAt === undefined ? {} : { askedAt }),
      };
      const upserted = upsertBoundedByQid(
        run.pendingQuestions ?? [],
        pending,
        WORKFLOW_RUNS_LIMITS.maxPendingQuestions,
      );
      return {
        ...run,
        pendingQuestions: upserted.list,
        ...(upserted.truncated || run.truncated ? { truncated: true } : {}),
      };
    }

    /**
     * The manager answered: that actor The round continues, the problem is no longer due.
     *
     * The answer itself**Not to project**: It is as `escalate` The tool is alive actor In the rotating record (in the cache life)
     * The whole round by bits is restored), here you just need to address the problem from"The debt"The line of the event journal still contains the original answer,
     * It is an audit, and"Who is now in debt?"This living fact is two things.
     */
    case "escalation-resolved": {
      const qid = nonEmptyString(payload.qid);
      if (qid === undefined) return run;
      return withoutPendingQuestions(run, (pending) => pending.qid !== qid);
    }

    /**
     * concurrency-changed: The process management system has been adjusted run where provider key of cap. Not touching `nodes[]` and actor The state:
     * cap It is a gate, not a nod workflow-runs-concurrency.ts.
     */
    case "concurrency-changed":
      return reduceConcurrencyChanged(run, payload);

    /** phase-entered / run-launched: Stage of association workflow-runs-phases.ts (The latter only translates the declaration phase table). */
    case "phase-entered":
      return reducePhaseEntered(run, payload);
    case "run-launched":
      return reduceRunLaunched(run, payload);

    case "run-settled": {
      const status = payload.status;
      const error = isPlainRecord(payload.error) ? payload.error : undefined;
      const message = typeof error?.message === "string" ? error.message : undefined;
      // The end-to-end vacuum stop: the truth is the stop in the process deferred, and the end run As defined, those who don’t listen
      // (cancel already allows cancelAsk They are rejected, and the entire record is disappeared after the process is passed`resolved` event
      // Keeping them is like putting a side bar out a question that is
      // impossible to answer — worse than not, because
      // It looks like it read"Someone is waiting". The emptiness happens**all**Finally, including completed: One has been completed run
      // If it is hanging pending, It’s just a shadow that will never have been written.
      // The cooling is "when the new ship is frozen?", the final run no more
      // to send anything — keep it only will allow the state head to show one
      // There is no object count. cap / ceiling They are this time run What is the historical fact and what is the historic fact.
      const cleared = withoutCooldown(withoutPendingQuestions(run, () => false));
      // actor in the three waiting / completed See the boundary run If it is final, then the final must be re-generated:
      // One that was created but never asked: at the moment the run ends, the actor is turned from "waiting" to "completed".
      // Three final words;`stopReason` only when stopped time of transportation,
      // The following indications only follow superseded The card is painted (which has been painted) run X Alternative link to the link).
      const carriedStopReason =
        status === "stopped" ? readWorkflowRunStopReason(payload.stopReason) : undefined;
      const supersededBy =
        carriedStopReason === "superseded" ? readRunIdField(payload.supersededBy) : undefined;
      // The previous journal by R `run-settled` of status is
      // The old terms cancelled / failed. Here "all ignored" is taken out of the closed set, and cold replay returns to the run that has already stopped
      // stayed running: The card is lighting, Cancel It is possible to cancel any of the events run You will never live again:
      // Not recognized word buttons errored Untold (not recovered, not bright) Resume), The document is retained, indicating which word is when the absence.
      // CLI The side of the cool return has been converted to a line-based welding settlement ( dynamic-workflow-run-replay.ts), This is the second gate on the line.
      const terminal = status === "completed" || status === "errored" || status === "stopped";
      const settledMessage = terminal
        ? message
        : (message ?? `run settled with an unrecognized status: ${String(status)}`);
      return withDerivedWorkflowActorStatuses({
        ...cleared,
        status: terminal ? status : "errored",
        ...(carriedStopReason === undefined ? {} : { stopReason: carriedStopReason }),
        ...(supersededBy === undefined ? {} : { supersededBy }),
        ...(settledMessage === undefined
          ? {}
          : { error: settledMessage.slice(0, WORKFLOW_RUNS_LIMITS.maxErrorLength) }),
        // can be recovered CLI Deciding on the load ( resume The same word of the door), here only transport; for the truth only present.
        ...(payload.resumable === true ? { resumable: true as const } : {}),
      });
    }
    // log / compaction not step, and not site id, So just lift the water level (they only enter the event log, not the map).
    default:
      return run;
  }
}

/** The engine `InstanceRef` / `ActorRef` Composite: Site id × The number is unable to be set, returning null. */
function workflowInstanceRef(value: unknown): { siteId: string; ordinal: number } | null {
  if (!isPlainRecord(value)) return null;
  const siteId = nonEmptyString(value.siteId);
  const ordinal = value.ordinal;
  if (siteId === undefined || typeof ordinal !== "number") return null;
  return { siteId, ordinal };
}

/**
 * by (siteId, ordinal) upsert Enter the list.
 *
 * The meaning of touching is**Rejecting new articles, still receiving existing articles update**: Cold the position of an instance running
 * "queued" On top, it is easier to mislead the reader than a minor list of instances (the graph on the picture will never show no beginning).
 */
function upsertBoundedByInstance<T extends { siteId: string; ordinal: number }>(
  list: readonly T[],
  entry: T,
  limit: number,
): { list: T[]; truncated: boolean } {
  const index = list.findIndex(
    (item) => item.siteId === entry.siteId && item.ordinal === entry.ordinal,
  );
  if (index >= 0) {
    const next = [...list];
    next[index] = entry;
    return { list: next, truncated: false };
  }
  if (list.length >= limit) return { list: [...list], truncated: true };
  return { list: [...list, entry], truncated: false };
}

/**
 * by `qid` upsert Into the border stop problem table.
 *
 * and `upsertBoundedByInstance` It is the same touch interface (rejected, still updated already), but the key is different: upgrade no
 * Site identity, qid It is the key. not combining the two into a pan-type function, because the key**Take the law**It is here
 * The only thing to say — after the merger, the call point is to transmit
 * a key-to-key function, but the reader cannot see it "what the table is
 * weighing?".
 */
function upsertBoundedByQid(
  list: readonly WorkflowRunPendingQuestion[],
  entry: WorkflowRunPendingQuestion,
  limit: number,
): { list: WorkflowRunPendingQuestion[]; truncated: boolean } {
  const index = list.findIndex((item) => item.qid === entry.qid);
  if (index >= 0) {
    const next = [...list];
    next[index] = entry;
    return { list: next, truncated: false };
  }
  if (list.length >= limit) return { list: [...list], truncated: true };
  return { list: [...list, entry], truncated: false };
}

/**
 * Filters pending questions and strips the pendingQuestions property entirely when empty.
 * An absent key indicates 0 pending questions, allowing UI sections to unmount cleanly.
 */
function withoutPendingQuestions(
  run: WorkflowRunState,
  keep: (pending: WorkflowRunPendingQuestion) => boolean,
): WorkflowRunState {
  const current = run.pendingQuestions;
  if (current === undefined) return run;
  const remaining = current.filter(keep);
  if (remaining.length === current.length) return run;
  if (remaining.length > 0) return { ...run, pendingQuestions: remaining };
  const { pendingQuestions: _emptied, ...withoutKey } = run;
  return withoutKey;
}

/** The problem/Additional description of the display above the world. missing the number to make the cut visible, with report Preview the same language. */
function boundedQuestionText(text: string): string {
  const limit = WORKFLOW_RUNS_LIMITS.maxQuestionLength;
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * Generates bounded report preview text.
 * Serialization matches serializeWorkflowArtifact to keep formatting consistent across
 * notification summaries and the run detail side pane.
 */
function workflowReportPreview(item: unknown): string {
  const text = serializeWorkflowArtifact(item) ?? "";
  const limit = WORKFLOW_RUNS_LIMITS.maxReportPreviewLength;
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * actor of `status` is**The Driving**of : Boundary C Except for `actor-created` No out of anything actor
 * The life cycle, so"This is actor Are you moving, are you waiting, is it done?"Only the name of the nodes and run The final answer.
 *
 * Key to Use `\0` Connect instead of any printed characters: siteId The engine is a string, using `-` This will give
 * ("a-1", 2) and ("a", "1-2") When the car is moved, keep the original realized separation meaning, only put the source code naked NUL
 * Write to translation `\0` — the same string when running, but the file
 * is no longer grep the eye in the eye.)
 */
function withDerivedWorkflowActorStatuses(run: WorkflowRunState): WorkflowRunState {
  // Three guidelines:
  //   running   There is a nod executing / repairing / nudged (The model request has been sent, is running)
  //   waiting   There is live The Node ( queued / dispatched / waiting), There are no nodes and run Unfinished
  //   completed The rest: all nodes have been settled, or run The end of all: the end of all run There is no one
  //             Still running or waiting, even some nodes settled The incident did not fall
  // `dispatched` is treated as waiting rather than running: session is initialized but first request is not yet executing;
  // active execution begins upon node-executing.
  const executing = new Set<string>();
  const live = new Set<string>();
  const owned = new Set<string>();
  for (const node of run.nodes) {
    if (node.actorSiteId === undefined || node.actorOrdinal === undefined) continue;
    const key = `${node.actorSiteId}\0${node.actorOrdinal}`;
    owned.add(key);
    switch (node.phase) {
      case "executing":
      case "repairing":
      case "nudged":
        executing.add(key);
        break;
      case "queued":
      case "dispatched":
      case "waiting":
        live.add(key);
        break;
      default:
        break;
    }
  }
  const runLive = run.status === "pending" || run.status === "running";
  return {
    ...run,
    actors: run.actors.map((actor) => {
      const key = `${actor.siteId}\0${actor.ordinal}`;
      const status: WorkflowRunActor["status"] = !runLive
        ? "completed"
        : executing.has(key)
          ? "running"
          : live.has(key) || !owned.has(key)
            ? "waiting"
            : "completed";
      return actor.status === status ? actor : { ...actor, status };
    }),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The name of the sub-agent was originally translated on the line. the name was by the script arbitrarily compiled (`agent("reader-" + paths.join("+"))`),
 * a 131 The name of the word is over `workflowRunActorSchema.name` of 128 The upper world, and CLI Not to check out, rendering end
 * Strictly test each — so the father session is here actor after each
 * appearance (online / recovery / initial snapshot)
 * All are rejected and subscribed `fault.subscription.recoveryFailed` Permanent failure. amendments and `boundedQuestionText` The family:
 * The producer according to schema The boundaries are cut off, online forever legal; the full name is still on journal (`dwf_actor.name`)and R.
 */
function boundedActorName(name: string | undefined): string | undefined {
  return name === undefined ? undefined : name.slice(0, WORKFLOW_RUNS_LIMITS.maxActorNameLength);
}

/**
 * The name of the birth stage. and
 * `boundedActorName` The name is the scripture author’s arbitrary string (`phase("check " + file)`),
 * The hyperbole will be rejected by the father after the session each
 * frame is rendered. **Directly cut, not missing** — this field is not read
 * to anyone
 * The text is a link key UI of `phaseNameMatches` It is the name that is linked back display The stage.
 */
function boundedPhaseName(name: string | undefined): string | undefined {
  return name === undefined ? undefined : name.slice(0, WORKFLOW_RUNS_LIMITS.maxPhaseNameLength);
}
