// ============================================================
// Two things the actor session relays: boundary count and seed-cut copying (amend-resume).
// ============================================================
//
// These two things must be in one module because they share one **load-bearing** invariant:
//
//   Boundary N ⇒ copy the first N messages from the source session, just enough to get the full transcript.
//
// The only reason it was created: message counting and message copying go through **the same accessor** ({@link ActorTranscriptStore.messages}),
// It is also what `resumeFromStore` reads at its core (core/src/runtime/methods/resume.ts).
// The three readers differ only in the active branch they switch to (e.g., only a count), or in the limit seen by two readers.
// It is two lengths; a cut-out transcript will be one more or one less — and that is exactly the boundary between "what the model sees" and "what the journal records."
// It looks silent, so: **change the number and change all three**.
//
// count offset (not the message id). The key property here is **copy the prefix without changes**: when copying to a new session, all ids change,
// count is not changed, it is copied. Boundary values remain valid as they are in the new session — the amendment chain (B copied from A, C copied from B)
// The foundation is this.

import {
  createMessageId,
  createPartId,
  type Logger,
  type MessageId,
  type MessageInfo,
  type MessagePart,
  type MessageWithParts,
  type PartId,
  type SessionId,
} from "@orvlet/contracts";
import { cloneMessageForFork, clonePartForFork } from "@orvlet/core";
import { WorkflowError, type ActorSessionSeed } from "@orvlet/dynamic-workflow";

/**
 * The driver page needs narrowed access to the session: read all messages of a session, write a message / a part.
 *
 * The type is {@link import("@orvlet/contracts").SessionStorePort}, which the production session store implements directly, so it can be passed in.
 * The reason for narrowing it to the same port as the run service's journal / task-link: the driver
 * needs only these three methods; declaring the whole store would imply "the driver has every session-store capability".
 */
export interface ActorTranscriptStore {
  messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]>;
  saveMessage(input: MessageInfo): Promise<void>;
  savePart(input: MessagePart): Promise<void>;
}

/**
 * The current **persisted** message count of an actor session (the boundary value for `ask`).
 *
 * This holds only because: the driver asks for this number at the end of an exchange, and the runtime's message persistence is awaited internally
 * (core `persistMessage` / `persistPart`), so the count is the total output of that exchange.
 */
export async function countActorTranscript(
  store: ActorTranscriptStore,
  sessionId: SessionId,
): Promise<number> {
  return (await store.messages({ sessionID: sessionId })).length;
}

/**
 * Copy the first `seed.messageCount` messages (and their parts) from the source session to the target session.
 *
 * Three properties:
 *
 * 1. **Only the prefix is read**. Every copied message and part gets a newly generated id — `message.id` / `part.id` is the whole key,
 *    while `saveMessage`'s upsert treats an id conflict as a new `session_id` value (see the adapters in
 *    messages.ts). Since the id changes, this is not a "copy" but a forward translation, i.e. **moving away**. The id requirements on `parentID`
 *    and parts are re-pointed, which is exactly what core's fork clone {@link cloneMessageForFork} /
 *    {@link clonePartForFork} does correctly (the fork function performs the same action: copying by value into another
 *    session, with children reusing local ids), so we reuse them here instead of writing a second version.
 * 2. **Idempotent, and never writes into a session that has started.** Two skip rules:
 *    - A target that already has ≥ `messageCount` messages is skipped: that is the resume of an
 *      amended run after a crash. The session id is derived from (runId, actorRef), so the session
 *      already holds the copied prefix plus its own messages, and copying again would duplicate it.
 *      A shorter target that holds only seed copies is a half-copied prefix and is completed: seed
 *      ids are derived from (target session, index), so re-copying upserts the same rows.
 *    - A target that holds any message that is not one of its own seed copies
 *      ({@link seededMessageId}) is skipped too. The boundary (`inFlight.messageBoundary`) is read
 *      from the predecessor session when the import cache is built and is not a journal fact; if it
 *      grew between two builds (the predecessor was resumed again, or a late background
 *      notification landed in it), an ordinary stop and resume of the amended run reaches this
 *      point with a larger boundary. Copying then would append the predecessor's later messages
 *      after the actor's own history (`message.sequence` is `max+1` on insert), silently and in the
 *      wrong order. Modified from upstream v3.14.3 (Apache-2.0; attribution in Orvlet NOTICE.md).
 * 3. **Failures are loud**. If the source session does not exist (read back empty) or is shorter than the boundary, the service created from the journal facts
 *    cannot be fulfilled by the seed store — corruption-level, not a low-level situation (the half-complete low-level case is handled service-side:
 *    candidates missing the chain should be abandoned there).
 *
 * @returns the actual number of copies; `undefined` when either skip rule applied (the caller
 *          treats both the same: no second hydration, see workflow-driver-transcript.ts).
 */
export async function seedActorTranscript(input: {
  logger?: Logger;
  seed: ActorSessionSeed;
  store: ActorTranscriptStore;
  targetSessionId: SessionId;
}): Promise<number | undefined> {
  const { logger, seed, store, targetSessionId } = input;
  const existing = await store.messages({ sessionID: targetSessionId });
  if (existing.length >= seed.messageCount) return undefined;
  if (!holdsOnlySeedMessages(existing, targetSessionId)) {
    // The seed boundary grew since the last build; this is the only place that can see it.
    logger?.warn?.("Dynamic workflow actor session already has its own history; seeding skipped", {
      event: "dynamic_workflow.actor.seed_skipped_live_session",
      existingMessageCount: existing.length,
      messageCount: seed.messageCount,
      module: "bootstrap.app",
      sessionId: targetSessionId,
    });
    return undefined;
  }

  const source = await store.messages({ sessionID: seed.sourceSessionId as SessionId });
  if (source.length < seed.messageCount) {
    throw new WorkflowError(
      "DriverError",
      `Cannot seed the subagent transcript: source session ${seed.sourceSessionId} has only ` +
        `${source.length} messages, but the boundary requires the first ${seed.messageCount}.`,
      { mismatch: { expected: String(seed.messageCount), got: String(source.length) } },
    );
  }

  // old id → New id: assistant of parentID and part It is the first to be revealed, and the first to have been revealed
  // So the earlier messages quoted by each message are inevitably already in the table (the subtitles are strictly increased).
  const messageIds = new Map<MessageId, MessageId>();
  for (let index = 0; index < seed.messageCount; index++) {
    const message = source[index]!;
    const nextMessageId = seededMessageId(targetSessionId, index);
    const cloned = cloneMessageForFork(message.info, {
      forkedSessionId: targetSessionId,
      messageIdMap: messageIds,
      nextMessageId,
    });
    messageIds.set(message.info.id, nextMessageId);
    await store.saveMessage(cloned);
    for (const [partIndex, part] of message.parts.entries()) {
      await store.savePart(
        clonePartForFork(part, {
          forkedSessionId: targetSessionId,
          messageIdMap: messageIds,
          nextMessageId,
          nextPartId: seededPartId(targetSessionId, index, partIndex),
        }),
      );
    }
  }
  return seed.messageCount;
}

/**
 * Copies of seeds id: by (Target Session, The previous point is down) pure certainty.
 *
 * Certainity is purchased**Half-coded repairability**: Repeated to half collapse, when hanging again, both lines will be the same id upsert Go back,
 * Not to be on the side of a meeting id already included runId and actorRef, So the copies of the two different objects session naturally don’t crash.
 */
/**
 * Whether the target holds only its own seed copies (message i is exactly seed id i). Ids rather
 * than counts or times: seed ids depend only on (target session, index). An empty session counts as
 * true. `messages()` returns messages in `sequence` order and seeds are written in index order, so
 * the index is the position.
 */
function holdsOnlySeedMessages(
  existing: readonly MessageWithParts[],
  targetSessionId: SessionId,
): boolean {
  return existing.every(
    (message, index) => message.info.id === seededMessageId(targetSessionId, index),
  );
}

function seededMessageId(targetSessionId: SessionId, index: number): MessageId {
  return createMessageId(`${targetSessionId}-seed-${index}`);
}

function seededPartId(targetSessionId: SessionId, index: number, partIndex: number): PartId {
  return createPartId(`${targetSessionId}-seed-${index}-${partIndex}`);
}
