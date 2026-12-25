import {
  boundDynamicWorkflowRunEventPayload,
  type DynamicWorkflowRunEvent,
  type DynamicWorkflowRunProgressPayload,
} from "@orvlet/contracts";
import type { RunEvent } from "@orvlet/dynamic-workflow";
import { isResumableSettlement } from "./dynamic-workflow-run-observation.js";
import { mintActorSessionId } from "./workflow-driver.js";

/**
 * RunEvent → Reporting of the event (**This note is the contract**): `type` The judgment of the incident,`payload` is the same
 * The object of the incident `type` The rest of the field, after {@link boundDynamicWorkflowRunEventPayload} There is limitation.
 * Do not deliberately restore the field name — read end (detal page event log) according to the type of event payload, the engine’s vocabulary is that schema.
 *
 * The type of engine is actually issued: run-started / actor-created / node-queued / node-dispatched /
 * node-repairing / node-nudged / node-settled / usage-updated / log / report / phase-entered /
 * run-settled.
 * (`executing` Not observable events;`compaction` v1 Never sent.) There are two other reasons **driver** to issue,
 * The same two routes of events: escalation-raised / escalation-resolved (workflow-driver.ts upgrade bridge).
 *
 * Add a new type of event**This function**It is zero change, that’s exactly"Not re-forming field names"Things I bought:`type` to judge differently,
 * payload The rest of the fields, here there is no branch liability according to the type of branch.**But there is actually a type of downstream switch**:
 * `orvlet-protocol-v4/product-projection.ts` of `applyWorkflowRunEvent` by different kinds of contracts,
 * `eventType` the form is `string` rather than `RunEvent["type"]`, lost one tsc not reporting — when the type of incident
 * Go to read that switch, I can’t expect a compiler.
 */
export function toProtocolEvent(sequence: number, event: RunEvent): DynamicWorkflowRunEvent {
  const { type, ...rest } = event;
  const { payload, truncated } = boundDynamicWorkflowRunEventPayload(
    rest as Record<string, unknown>,
  );
  return { sequence, type, payload, ...(truncated ? { truncated } : {}) };
}

/**
 * RunEvent → The session event load.`payload` and {@link toProtocolEvent} The same line (one sequence,
 * Two consumers, two more**The field of origin**.
 *
 * The field is placed payload **outside**It is intentionally: payload must be kept"What is the engine"Otherwise, the event record
 * The two fields each are not observable facts, but without them downs can only rebuild a contract by themselves:
 *
 *   - `actorSessionId`: Boundary C of actor-created No session id (It is by driver and the (Jean)
 *     renderer by (runId, actorRef) Getting yourself, it’s equal to sanitize Contract is copied UI Closed; Called here
 *     to make it**The same function**, It is not possible to drift on either side (testing the equivalent).
 *   (There was a second field `spentTokens`: The Old budget-updated The remaining amount. now usage-updated
 *   The total amount of money that has been spent, and dwf_run.spent_tokens In the same synchronous step, it does not need to be derived.)
 */
export function toProgressPayload(input: {
  event: RunEvent;
  runId: string;
  sequence: number;
  toolCallId?: string;
  /** run of the point inputId; only when actor-created / run-settled The second time (the second time of the second time). */
  launchInputId?: string;
  /** Modified run The first one; only in `run-started` Updated (carton’s “adjusted” from run X"). */
  resumedFrom?: string;
  /**
   * Concurrency limit at launch time; emitted only in `run-started`.
   *
   * The engine exposes `caps.maxConcurrency` and compares it against concurrencyCeiling;
   * the ceiling is determined by host hardware facts (core count), which the engine does not inspect directly.
   */
  concurrencyCeiling?: number;
  /**
   * Optional sub-agent model for this run; emitted in `run-started` only when specified.
   *
   * The engine does not track model resolution directly (which lives on the host), so omission implies
   * the sub-agent runs on the parent session's model.
   */
  subagentModel?: string;
}): DynamicWorkflowRunProgressPayload {
  const {
    event,
    runId,
    sequence,
    toolCallId,
    launchInputId,
    resumedFrom,
    concurrencyCeiling,
    subagentModel,
  } = input;
  const protocolEvent = toProtocolEvent(sequence, event);
  return {
    runId,
    ...(toolCallId === undefined ? {} : { toolCallId }),
    sequence,
    eventType: protocolEvent.type,
    // `run-settled` With one more `resumable`:
    // resume The word of the door is only CLI Projects and UI Only carry this person, never carry it on its own status and guidance.
    // The word = stopped ∧ non- superseded; Cold back to the orphan
    // Give the same key — two words and one word isResumableSettlement). stopReason / supersededBy the incident was revealed.
    // `run-started` Multiple Bands `resumedFrom`: The engine incident does not take it (the engine does not read it) lineage), But the card to paint this side.
    // There is more band in the same shirt `concurrencyCeiling`: The engine is its own caps, “This is a default value.”
    // Take it and the host’s roof compared (see the field notation above), both are not related to each other, their absence is not out of each other.
    payload:
      event.type === "run-settled" && isResumableSettlement(event.status, event.stopReason)
        ? { ...protocolEvent.payload, resumable: true }
        : event.type === "run-started"
          ? {
              ...protocolEvent.payload,
              ...(resumedFrom === undefined ? {} : { resumedFrom }),
              ...(concurrencyCeiling === undefined ? {} : { concurrencyCeiling }),
              ...(subagentModel === undefined ? {} : { subagentModel }),
            }
          : protocolEvent.payload,
    ...(protocolEvent.truncated ? { truncated: true } : {}),
    ...(event.type === "actor-created"
      ? { actorSessionId: mintActorSessionId(runId, event.actor) }
      : {}),
    // The third field of derivation: the downstream only on these two events
    // Need a point — actor-created the registration agency is affiliated, run-settled finalized to run all of the agents.
    ...((event.type === "actor-created" || event.type === "run-settled") &&
    launchInputId !== undefined
      ? { launchInputId }
      : {}),
  };
}
