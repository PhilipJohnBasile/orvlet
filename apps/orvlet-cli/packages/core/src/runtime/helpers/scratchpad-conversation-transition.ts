import { isDeepStrictEqual } from "node:util";
import type { MessageId, MessageWithParts, SessionEntryInfo, SessionRevert } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { PipelineScratchpadCheckpoint } from "../../subagent/pipeline-scratchpad-checkpoint.js";
import { runtimeScratchpadMaintenance } from "./pipeline-scratchpad.js";

export function scratchpadBoundaryForMessages(runtime: AgentRuntimeInternal, messages: readonly MessageWithParts[]): PipelineScratchpadCheckpoint | undefined {
  if (messages.length === 0) return { version: 1, ownerSessionId: String(runtime.sessionId), snapshotId: null, revision: 0 };
  const completed = [...messages].reverse().find(message => message.info.role === "assistant" &&
    (message.info.time.completed !== undefined || message.info.anchor?.boundaryMessageId === message.info.id));
  return completed?.info.anchor?.pipelineScratchpadBoundary;
}

/** Reachable consumer orchestration. The registered root queue and public storage port own the transition. */
export async function commitScratchpadConversationTransition(runtime: AgentRuntimeInternal, options: {
  messages: readonly MessageWithParts[];
  revert: SessionRevert & { kind: "conversation_rewind"; branchGeneration: number; branchCutAfterMessageID: MessageId; keptMessageIDs: MessageId[] };
  target?: PipelineScratchpadCheckpoint;
  expectedRevert: SessionRevert | null;
  expectedRestoreEntries?: SessionEntryInfo[];
  redoEntry?: (references?: { prior: PipelineScratchpadCheckpoint; target: PipelineScratchpadCheckpoint }) => SessionEntryInfo;
  onCommitted?: (atomic: boolean) => void;
  beforeCommit?: () => Promise<void>;
  rollbackPreparation?: () => Promise<void>;
}): Promise<void> {
  const database = runtime.sessionStore;
  if (!database) throw new Error("Conversation storage is not available.");
  const maintenance = runtimeScratchpadMaintenance(runtime);
  const commit = async (prepared?: import("../../subagent/pipeline-scratchpad-v153-row-1166.js").PreparedScratchpadTransition) => {
    let committed = false;
    try {
    const session = await database.getSession(runtime.sessionId);
    if (!session || !isDeepStrictEqual(session.revert ?? null, options.expectedRevert) || options.revert.branchGeneration !== (session.revert?.branchGeneration ?? 0) + 1 ||
        runtime.branchGeneration !== (session.revert?.branchGeneration ?? 0)) throw new Error("The conversation branch changed before preparation.");
    if (prepared && !database.commitConversationBranchBundle) throw new Error("Atomic conversation checkpoint storage is unavailable.");
    const restoreEntries = prepared ? options.expectedRestoreEntries ?? await database.sessionEntries!({sessionID: runtime.sessionId, type: "runtime/checkpoint_restore"}) : [];
    await options.beforeCommit?.();
    if (prepared) {
      const redo = options.redoEntry?.(prepared.entry ? {prior: prepared.prior!, target: prepared.target!} : undefined);
      prepared.assertCurrent();
      await database.commitConversationBranchBundle!({
        sessionID: runtime.sessionId, expectedRevert: session.revert ?? null,
        expectedMessageIds: options.messages.map(message => message.info.id),
        expectedEntrySets: [{type: "runtime/pipeline_scratchpad", entries: prepared.expectedEntries},
          {type: "runtime/checkpoint_restore", entries: restoreEntries}],
        ...(prepared.entry ? {} : {legacyAbsentScratchpad: true}),
        revert: options.revert, entries: [...(prepared.entry ? [prepared.entry] : []), ...(redo ? [redo] : [])],
      });
    } else {
      const saved = await database.sessionEntries?.({sessionID: runtime.sessionId, type: "runtime/pipeline_scratchpad"}) ?? [];
      if (saved.length || (options.target && options.target.snapshotId !== null)) throw new Error("The exact scratchpad checkpoint owner is unavailable.");
      // Legacy partial stores have no scratchpad history or metadata; preserve that absence.
      await database.setRevert({sessionID: runtime.sessionId, revert: options.revert});
    }
    // Publish the durable branch before any projection, event or caller await can fail.
    committed = true;
    runtime.branchGeneration = options.revert.branchGeneration;
    options.onCommitted?.(prepared !== undefined);
    try { runtime.runtimeTaskRegistry.setActiveBranchGeneration?.(options.revert.branchGeneration); }
    catch (error) { throw new Error(`Conversation transition committed, but its branch registry could not be refreshed: ${error instanceof Error ? error.message : String(error)}`, {cause: error}); }
    } catch (error) {
      if (!committed && options.rollbackPreparation) {
        try { await options.rollbackPreparation(); }
        catch (compensation) { throw new AggregateError([error, compensation], "Conversation transition failed and workspace compensation was incomplete.", {cause: error}); }
      }
      throw error;
    }
  };
  if (maintenance) await maintenance.withCheckpointTransition(options.target, commit);
  else await commit();
}
