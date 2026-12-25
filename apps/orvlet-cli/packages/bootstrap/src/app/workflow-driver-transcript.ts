// ============================================================
// AgentRuntime-backed WorkflowDriver: list replacement (the private parts of the amend-resume driver)
// ============================================================
// workflow-driver.ts hit the oxlint max-lines limit (400), so the driver's transcript side was pulled out —
// the distinct pieces being actor transcript termination (seedActorSession), ask boundary accounting (countSessionTranscript), and rewrite
// (journalAskMessageBoundary) — split out of this file into free functions; the public surface is unchanged
// workflow-actor-transcript.ts (copying and counting); here there are only the driver's calls to it and its failures,
// The original methods are preserved, with only `this.deps` / `this.journal` replaced by explicit deps.

import type { SessionId } from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import {
  refToString,
  WorkflowError,
  type ActorSessionSeed,
  type InstanceRef,
} from "@orvlet/dynamic-workflow";
import { countActorTranscript, seedActorTranscript } from "./workflow-actor-transcript.js";
import type { AgentRuntimeWorkflowDriverDeps, SessionState } from "./workflow-driver-types.js";

/**
 * Diff actor transcript termination (amend-resume): copy the first N messages of the source session into a newly forged session, then let runtime
 * start from that one.
 *
 * The order is **load-bearing**: the three steps cannot be changed:
 *   1. The factory has already returned ⇒ the session row exists (`message.session_id` has an FK to `session(id)`, so copying first would fail.)
 *   2. Copy into the **persistent layer**, not the in-memory history — both readers depend on it: the current run reads it,
 *      and **future runs that amend it** (the chain walk takes this session as its transcript source);
 *   3. The hydration is the existing `resumeFromStore` (and resume reruns the same machinery), never a second hydration path.
 *      The session and the messages are already in the right order, so nothing copied here would trigger the `SessionNotFound → all new`
 *      fallback branch: that branch's outcome is "session was cleared", whereas here it can only mean the wiring is wrong — i.e. a loud failure.
 *
 * Step 3's **condition**: if anything really was copied, it must be hydrated; if no journal id was recorded, that means
 * runtime has already completed the resume path (via attachActorSession), and hydrating once more
 * would only yield a single SessionResumed, since one round of SessionStart means neither condition holds (it would overwrite the copy)
 * and journal has no record = the previous transcript was copied and putActor is the safeguard; otherwise runtime would end up with a
 * message session running from an empty context.
 */
export async function seedActorSession(
  deps: AgentRuntimeWorkflowDriverDeps,
  input: {
    journaledSessionId: string | undefined;
    runtime: AgentRuntime;
    seed: ActorSessionSeed;
    sessionId: SessionId;
  },
): Promise<void> {
  const { journaledSessionId, runtime, seed, sessionId } = input;
  const store = deps.actorTranscriptStore;
  if (store === undefined) {
    throw new WorkflowError(
      "DriverError",
      `Subagent session ${sessionId} carries a transcript seed, but the driver has no ` +
        `transcript store (wiring error).`,
    );
  }
  const copied = await seedActorTranscript({
    ...(deps.logger ? { logger: deps.logger } : {}),
    seed,
    store,
    targetSessionId: sessionId,
  });
  if (copied === undefined && journaledSessionId !== undefined) return;
  await runtime.resumeFromStore();
}

/** The number of sessions has been scattered by the number of messages; failure means leaving the account (from the absence of the boundaries, not a wrong boundary). */
export async function countSessionTranscript(
  deps: AgentRuntimeWorkflowDriverDeps,
  state: SessionState,
  instance: InstanceRef,
): Promise<number | undefined> {
  const store = deps.actorTranscriptStore;
  if (store === undefined) return undefined;
  try {
    return await countActorTranscript(store, state.sessionId);
  } catch (error) {
    deps.logger?.warn?.("Dynamic workflow ask message boundary count failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "dynamic_workflow.ask.message_boundary.count_failed",
      instance: refToString(instance),
      module: "bootstrap.app",
      sessionId: state.sessionId,
    });
    return undefined;
  }
}

/**
 * Add the number limit to this ask of journal The (`NodeRecord.messageBoundary`).
 *
 * and stats filling back**The family**: The record written during the engine settlement does not contain this field (it is driver The fact is there, so here
 * Go to the same reading — `getNode` get the entire record, just add the boundaries again `putNode`, status / result /
 * actorSeq / inputHash / stats One is not moving. It’s necessary after settlement: the engine is replaced by the whole one
 * It will be deleted before.
 *
 * each of ask It is written, not distinguished/Anonymous and modified/Normal run: **Anonymous or not is determined by import**, and any run
 * It is the potential for future repairs. the cost is every ask A small writing.
 *
 * There are two reasons for each: the record is not available ( run No place to write;`currentInstance` We have changed people to explain this meeting
 * The next has begun ask, the length counted at this moment is no longer part of this exchange — I prefer to leave the border absent ask not to be introduced,
 * Not to write a big value (cutting will bring a lot of the next time) ask The beginning).
 */
export function journalAskMessageBoundary(
  deps: AgentRuntimeWorkflowDriverDeps,
  state: SessionState,
  instance: InstanceRef,
  boundary: number,
): void {
  const key = refToString(instance);
  if (state.currentInstance !== undefined && refToString(state.currentInstance) !== key) return;
  const runId = deps.runId ?? "run";
  try {
    const recorded = deps.journal.getNode(runId, instance.siteId, instance.ordinal);
    if (recorded === undefined) return;
    deps.journal.putNode({ ...recorded, messageBoundary: boundary });
  } catch (error) {
    // Accounting in failure should not hang one that has been settled well ask (And running out here promise Going up will only become
    // unhandled rejection). The price is the same as the failure of the calculation: this ask not to enter, run Therefore, it is not possible to be advanced.
    deps.logger?.warn?.("Dynamic workflow ask message boundary write failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "dynamic_workflow.ask.message_boundary.write_failed",
      instance: key,
      module: "bootstrap.app",
      runId,
    });
  }
}
