// undoMemoryChange (specs/agent-memory.md, "Memory changes are visible and can be undone"): the
// user undoes one memory change from its conversation marker. The session runtime restores the
// memory files and appends memory_change_undone, which marks the row undone.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

class V4MemoryUndoUnavailableError extends Error {
  readonly reasonCode = "fault.memoryUndo.unavailable";
  constructor() {
    super("Memory is off for this task, so the change cannot be undone here. Turn memory on first.");
  }
}

class V4MemoryUndoFailedError extends Error {
  readonly reasonCode = "fault.memoryUndo.failed";
}

async function undoMemoryChange(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["undoMemoryChange"];
  const result = await record.app.runtime.undoMemoryChange(payload.changeId);
  if (result.status === "unavailable") throw new V4MemoryUndoUnavailableError();
  if (result.status === "failed") throw new V4MemoryUndoFailedError(result.message);
  host.logger?.info?.("v4 memory change undone", { sessionId: record.app.sessionId, files: result.names.length });
  return undefined;
}

export const memoryChangeHandlers = { undoMemoryChange };
