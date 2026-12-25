// ============================================================
// Workflow escalation question registry (the only link between driver and run service)
// ============================================================
// actor of `escalate` stays in the driver; it holds its ask turn
// The answer entry point is `resolveQuestion` in run service; it owns the port—the link between the two
// One of them is the qid: this document is that table, and only that table: no I/O, no persistence, no engine knowledge.
//
// Why not pass the driver instance to the service: the driver is created by `makeDriver(sink)` in `runWorkflowScript`
// **during** construction, the service never sees it. A table is passed in, rather than getting an instance at launch, which is captured
// It lives for less than one turn (the table exists before launch; registration and query naturally share the life cycle).
//
// **In-memory, sharing the same lifetime as the pending deferred**. Intentionally unstable: when the process dies, the deferred is dead; a persisted
// pending table would only lie (it would let the master agent answer a question that no one is waiting for anymore) on resume—that
// ask would remain live in the run; the actor asks again and gets a new qid, and the old id is structurally refused.
//
// The area of action is**each of run service Examples of one**(≈ each of app Session) instead of a module-level single instance: share a copy across session
// A table is equivalent to opening a cross-session response hole, with the same discipline as the existing "size up only sees this session" in the repository
// **Everyone is flying run**, This is exactly qid The only reason must be the whole.

import type {
  DynamicWorkflowResolveQuestionResult,
  DynamicWorkflowRunPendingQuestion,
} from "@orvlet/contracts";

/**
 * has left qid Number of memories.**There are boundaries**: A running session can ask questions and answers many times
 * Silent growth of memory. after being expelled `resolveQuestion` I will only bring it back `unknown_question` — that is honest
 * “I don’t know this.” id"), Not a wrong answer.
 */
const RETIRED_HISTORY_LIMIT = 256;

/** Requirements for registration ( driver to be provided; qid has been driver and the good). */
export interface ParkedQuestionInput {
  qid: string;
  runId: string;
  /** Questioned actor, `refToString` The form (as `actor#1@1`). */
  actor: string;
  /** actor The valid name (`agent("poet")` of `"poet"`); Anonymous actor The absence, not synthesizing the underlying label. */
  actorName?: string;
  question: string;
  context?: string;
  askedAt: number;
}

/** a qid Reasons to leave: Deciding later resolve Which structural rejection is received. */
type RetiredReason = "resolved" | "withdrawn";

export interface WorkflowEscalationRegistry {
  /**
   * Registering a problem in a stop.`settle` by driver Offer, dissolve when you receive the answer deferred.
   *
   * Callers must first {@link isTaken} guaranteed qid not taken into account (driver the crop cycle does this.) —
   * Repeated registration will silently cover the first stop point, which is the result of the wrong answer.
   */
  park(entry: ParkedQuestionInput, settle: (answer: string) => void): void;
  /** qid whether they have been occupied (in staying or withdrawn). driver made of qid It is guaranteed to be the only one. */
  isTaken(qid: string): boolean;
  /**
   * Remove a stop**not answered**: ask was cancelled / turn When Failure driver Called by ( deferred on that side
   * by driver rejects it itself). Subsequently, for that qid of resolve Get `run_not_in_flight`.
   */
  withdraw(qid: string): void;
  /** Three categories of structuralization refuse each to declare the current situation and the next step. */
  resolve(qid: string, answer: string): DynamicWorkflowResolveQuestionResult;
  /** Some of run Ask the questions in order.Follow the question `pendingQuestions` The source of projection. */
  pendingFor(runId: string): DynamicWorkflowRunPendingQuestion[];
}

interface ParkedQuestion extends ParkedQuestionInput {
  settle: (answer: string) => void;
}

export function createWorkflowEscalationRegistry(): WorkflowEscalationRegistry {
  // Map The question is the question order ( pendingFor It is directly dependent on it, no other sequence).
  const parked = new Map<string, ParkedQuestion>();
  const retired = new Map<string, RetiredReason>();

  const retire = (qid: string, reason: RetiredReason): void => {
    parked.delete(qid);
    retired.set(qid, reason);
    while (retired.size > RETIRED_HISTORY_LIMIT) {
      // Map The iteration order is the insert order, so the first key is the oldest.
      const oldest = retired.keys().next();
      if (oldest.done === true) break;
      retired.delete(oldest.value);
    }
  };

  return {
    park(entry, settle) {
      parked.set(entry.qid, { ...entry, settle });
    },

    isTaken(qid) {
      return parked.has(qid) || retired.has(qid);
    },

    withdraw(qid) {
      // It is only relevant to the items in the stop: already resolved of qid It should not be lowered `run_not_in_flight`
      // (That would rewrite "response has been sent" to "no one is waiting", and the two different facts are shown to the master's agent).
      if (!parked.has(qid)) return;
      retire(qid, "withdrawn");
    },

    resolve(qid, answer) {
      const entry = parked.get(qid);
      if (entry === undefined) {
        const reason = retired.get(qid);
        if (reason === "resolved") {
          return {
            ok: false,
            reason: "already_resolved",
            message:
              `Question ${qid} was already answered and the subagent has moved on with that ` +
              `answer. No need to answer again; if you have more to add, wait for its next ` +
              `escalation.`,
          };
        }
        if (reason === "withdrawn") {
          return {
            ok: false,
            reason: "run_not_in_flight",
            message:
              `The ask that raised question ${qid} is no longer in flight (the run was ` +
              `cancelled, or that ask already failed), so nobody is waiting for this answer. ` +
              `Use GetWorkflowRun to see the run's current state before deciding what to do next.`,
          };
        }
        return {
          ok: false,
          reason: "unknown_question",
          message:
            `Unknown question id ${qid}. It may be misspelled, or it may come from a process ` +
            `that is gone: parked questions are not persisted, so they vanish on restart (a ` +
            `resume makes the subagent ask again under a new id). Use GetWorkflowRun to read ` +
            `the run's pendingQuestions for the ids that are actually awaiting an answer.`,
        };
      }
      retire(qid, "resolved");
      // settle Calling after departure: it will be synchronized to dissolve actor on that side deferred, Anything on that chain
      // (In the same round again and again escalate)We must all see one that no longer contains a copy qid of the table.
      entry.settle(answer);
      return { ok: true, qid };
    },

    pendingFor(runId) {
      const out: DynamicWorkflowRunPendingQuestion[] = [];
      for (const entry of parked.values()) {
        if (entry.runId !== runId) continue;
        out.push({
          qid: entry.qid,
          actor: entry.actor,
          ...(entry.actorName === undefined ? {} : { actorName: entry.actorName }),
          question: entry.question,
          ...(entry.context === undefined ? {} : { context: entry.context }),
          askedAt: entry.askedAt,
        });
      }
      return out;
    },
  };
}
