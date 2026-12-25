// ============================================================
// AgentRuntime-backed WorkflowDriver: escalation upgrade bridge
// ============================================================
// Split out of workflow-driver.ts to satisfy the oxlint max-lines limit (400). The four methods of the fourth sequence (escalation questions)—session-level escalate entry point, qid setting and responding,
// full session—extracted from this file into free functions; driver only performs the low-level assignment. The public API is unchanged, still exported from
// workflow-driver.ts.
//
// The four functions touch all driver state via {@link EscalationHost}: inputs to the host table (session table, qid counter check,
// deps, per-run route count, dual-route record). This file holds no state of its own—the original methods are written, only
// `this.` Change to `host.`.

import type {
  EscalateQuestionRequest,
  SessionId,
  WorkflowEscalateOutcome,
  WorkflowEscalatePort,
} from "@orvlet/contracts";
import {
  refToString,
  WorkflowError,
  type ActorRef,
  type PersonaSpec,
  type RunEvent,
} from "@orvlet/dynamic-workflow";
import {
  ESCALATION_BUDGET_EXHAUSTED,
  MAX_ESCALATIONS_PER_ASK,
  defer,
  effectiveActorName,
  normalizeEscalationContext,
  questionIdFragments,
} from "./workflow-driver-helpers.js";
import type { AgentRuntimeWorkflowDriverDeps, SessionState } from "./workflow-driver-types.js";

/**
 * The driver bridge holds a **reference** to the host driver's private state (not a copy): the `sessions` /
 * `qidToSession` tables in the class, `nextEscalationSeq` is incremented per run, and `record` is the
 * second landing point (journal + emit; the order must not change—see the driver's record note).
 */
export interface EscalationHost {
  readonly deps: AgentRuntimeWorkflowDriverDeps;
  readonly sessions: ReadonlyMap<string, SessionState>;
  readonly qidToSession: Map<string, SessionState>;
  /** Get the next per-run escalation sequence number (the second segment of qid). */
  nextEscalationSeq(): number;
  record(event: RunEvent): void;
}

/**
 * The answer to an escalation post (run service registration). and {@link AgentRuntimeWorkflowDriver.respondToSubmit} family:
 * Deferred release, let the `escalate` tool result become this answer, actor round continues.
 *
 * return false means the driver has no such qid (run absent, or cancelAsk was just called; the registration is in call
 * This method has been used before qid returns), so no more registration is written here — the two sides will be deleted once, and "reply" and
 * "withdrawal" would cover each other.
 */
export function respondToParkedEscalation(
  host: EscalationHost,
  qid: string,
  answer: string,
): boolean {
  const state = host.qidToSession.get(qid);
  if (state === undefined) return false;
  const deferred = state.pendingEscalations.get(qid);
  host.qidToSession.delete(qid);
  state.pendingEscalations.delete(qid);
  if (deferred === undefined) return false;
  try {
    host.record({ type: "escalation-resolved", qid, answer });
  } catch (error) {
    // and the raise path is **the opposite**: if it isn't written in, no one can see the question there, so stopping would only
    // leave the actor permanently blocked; therefore withdraw and throw. Here the actor is waiting for this answer, for observing the incident
    // keeping it hanging is a worse outcome; warn, and the answer is delivered.
    host.deps.logger?.warn?.("Dynamic workflow escalation resolved event not journaled", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "dynamic_workflow.escalation.resolved_journal_failed",
      module: "bootstrap.app",
      qid,
      runId: host.deps.runId ?? "run",
    });
  }
  deferred.resolve(answer);
  return true;
}

/**
 * Clear all escalation questions on a session: reject deferred (the handler is no longer suspended), leaving the registration entry
 * (later replies to these qids return `run_not_in_flight`).
 *
 * Three call sites cover all abnormal ask routes: `cancelAsk` (the engine was cancelled), `onTurnRejected`
 * (the turn itself failed—no one has read the tool result now), `startAsk` (we changed the next session ask).
 * The normal route does not need it: when stopping escalate it will stop the turn; ask cannot settle while the answer is still owed.
 */
export function withdrawSessionEscalations(host: EscalationHost, state: SessionState): void {
  if (state.pendingEscalations.size === 0) return;
  const entries = [...state.pendingEscalations];
  state.pendingEscalations.clear();
  for (const [qid, deferred] of entries) {
    host.qidToSession.delete(qid);
    host.deps.escalationRegistry.withdraw(qid);
    deferred.reject(
      new WorkflowError("Cancelled", `Escalation ${qid} was cancelled along with its ask.`),
    );
  }
}

/**
 * Create a session upgrade port:`escalate` handler mid-turn Call it and block the head agent to answer.
 *
 * and {@link AgentRuntimeWorkflowDriver.makeSubmitPort} The only difference is that the opposite end is not the engine but the main agent:
 *   1. **Not to report sink**. Motor core zero change — upgrading is all on driver execution ask within the border (and
 *      repair / nudge the same level, zero I/O The state machine does not perceive it. the incident goes on journal + emit Two routes.
 *   2. **There can be several stops**(Key to = qid), Because one round of models can be delivered parallelly several escalate to call.
 *
 * The two early returns**The Normal Tool Results**Instead of making a mistake: a mistake when the budget is exhausted will only allow the model to make it
 * When a failure can be re-tested, repeatedly hit the same wall — and the reason for this characteristic existence is the elimination of that emptiness.
 */
export function makeSessionEscalatePort(
  host: EscalationHost,
  sessionId: SessionId,
  actor: ActorRef,
  persona: PersonaSpec,
): WorkflowEscalatePort {
  const actorName = effectiveActorName(persona);
  return {
    escalate: (request: EscalateQuestionRequest): Promise<WorkflowEscalateOutcome> => {
      const state = host.sessions.get(sessionId);
      if (state === undefined || state.currentInstance === undefined) {
        // No to fly ask: The problem is no place to stop. not standing, not hanging (and submit The same name of the Guardian is the same argument).
        return Promise.resolve({
          kind: "refused",
          reason: "no_active_ask",
          message:
            "No ask is in flight, so there is nowhere to park this question and nobody " +
            "would answer it. Escalate only while working on an ask.",
        });
      }
      if (state.escalationsUsed >= MAX_ESCALATIONS_PER_ASK) {
        // per-ask The limit ( nudge The budget of the family: 4 The next step is short and never stops.
        return Promise.resolve({
          kind: "refused",
          reason: "budget_exhausted",
          message: ESCALATION_BUDGET_EXHAUSTED,
        });
      }
      state.escalationsUsed++;

      const qid = mintEscalationQuestionId(host);
      const deferred = defer<string>();
      state.pendingEscalations.set(qid, deferred);
      host.qidToSession.set(qid, state);
      const context = normalizeEscalationContext(request.context);
      // The Clock**Read only once**, Event and stop record shared: two locations each Date.now() The same problem is in the event
      // With the quick picture with a difference of a few milliseconds of two questions moments, and the downward is to take it into account “how long it was waiting.”
      const askedAt = Date.now();
      host.deps.escalationRegistry.park(
        {
          qid,
          runId: host.deps.runId ?? "run",
          actor: refToString(actor),
          ...(actorName === undefined ? {} : { actorName }),
          question: request.question,
          ...(context === undefined ? {} : { context }),
          askedAt,
        },
        (answer) => {
          respondToParkedEscalation(host, qid, answer);
        },
      );
      try {
        host.record({
          type: "escalation-raised",
          qid,
          actor,
          ...(actorName === undefined ? {} : { actorName }),
          question: request.question,
          ...(context === undefined ? {} : { context }),
          askedAt,
        });
      } catch (error) {
        // journal Not to write in durable Question record, and stop will be given actor Unlimited blocked in one
        // No one can see the problem. withdraw the registration and give the error to handler, It is more honest than quiet.
        state.pendingEscalations.delete(qid);
        host.qidToSession.delete(qid);
        host.deps.escalationRegistry.withdraw(qid);
        throw error;
      }
      return deferred.promise.then((answer) => ({ kind: "answered", answer, qid }) as const);
    },
  };
}

/**
 * The only problem of the whole id: `dwfq-<runId Part of>-<seq>`.
 *
 * Parts for human debugging identification (verbally untransparent) — the model is just taking it token to come back, seq is per-run the single.
 * The short part ( 8 In extreme circumstances, it may hit another person run The first part, so the candidate submit according to the length, take the first
 * Not included in the registration:**The final candidate is complete runId**, and “ runId The only × per-run The Single seq"according to construction
 * No collision, so this cycle will inevitably end in a unoccupied id All occupation may only mean two driver shared
 * The same runId (This is a time when a loud failure is not a question that will be wrongly matched id.
 */
function mintEscalationQuestionId(host: EscalationHost): string {
  const seq = host.nextEscalationSeq();
  for (const fragment of questionIdFragments(host.deps.runId ?? "run")) {
    const candidate = `dwfq-${fragment}-${seq}`;
    if (!host.deps.escalationRegistry.isTaken(candidate)) return candidate;
  }
  throw new WorkflowError(
    "DriverError",
    `Cannot mint a free escalation question id for run ${host.deps.runId ?? "run"} ` +
      `(seq=${seq}): every candidate is already taken in the registry. Two drivers may be ` +
      `sharing one runId.`,
  );
}
