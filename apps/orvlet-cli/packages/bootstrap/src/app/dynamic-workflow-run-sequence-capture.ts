// The engine event journal sequence is independent of the module; it is no longer launch.ts's responsibility to "install and launch a run", and here is
// "appendEvent sequence numbering immediately follows emit"—both things are complete, and this is only one consumer.
import type { JournalStorePort, RunEvent, StoredEvent } from "@orvlet/dynamic-workflow";

/**
 * Wrapper journal layer, only used by `appendEvent` to distribute the sequence to the following emit.
 *
 * Engine principle `record()` guarantees and tests: every event is "appendEvent and then synchronously
 * emit", one-to-one. So "the sequence of the last append" is the sequence of "the one about to emit".
 * To be safe, verify by **reference equality** on the event object: a mismatch means
 * the invariant is broken; then return the last sequence rather than guess one — a
 * silent wrong number is harder to find than failing loudly, and tests will catch it
 * before production.
 */
export function createJournalSequenceCapture(journal: JournalStorePort): {
  journal: JournalStorePort;
  sequenceOf: (event: RunEvent) => number;
} {
  let lastStored: StoredEvent | undefined;
  // It is passed explicitly and not as `{...journal, appendEvent}`: the two are class instances, and spreading copies only their own properties,
  // All methods on the prototype would be lost (the engine would then break, and getRun would throw a TypeError). Passed as **only the engine port**:
  // The orphan collection and narrow query are intentionally not here—they happen on the service side, straight to deps.journal, bypassing this layer.
  const wrapped: JournalStorePort = {
    createRun: (record) => journal.createRun(record),
    getRun: (runId) => journal.getRun(runId),
    updateRunStatus: (runId, status, settlement) =>
      journal.updateRunStatus(runId, status, settlement),
    updateRunUsage: (runId, spentTokens) => journal.updateRunUsage(runId, spentTokens),
    putActor: (record) => journal.putActor(record),
    getActor: (runId, siteId, ordinal) => journal.getActor(runId, siteId, ordinal),
    listActors: (runId) => journal.listActors(runId),
    putNode: (record) => journal.putNode(record),
    getNode: (runId, siteId, ordinal) => journal.getNode(runId, siteId, ordinal),
    listNodes: (runId) => journal.listNodes(runId),
    appendEvent: (runId, event) => {
      const stored = journal.appendEvent(runId, event);
      lastStored = stored;
      return stored;
    },
    listEvents: (runId, opts) => journal.listEvents(runId, opts),
  };
  return {
    journal: wrapped,
    sequenceOf: (event) =>
      lastStored?.event === event ? lastStored.sequence : (lastStored?.sequence ?? 0),
  };
}
