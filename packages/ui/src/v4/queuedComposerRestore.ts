// Cancel returns a removed prompt to a free composer after the owner acknowledges deletion.
// Pencil edits use the separate queue edit scope and keep the item in place.
import type {
  AttachmentRef,
  CommandAck,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import { v4QueuedCommandText } from "@/v4/slashCommands.js";

export interface QueuedComposerRestoreTarget {
  baseRevision: number;
  queueItemId: string;
  sourceCommandId: string;
  inputKind: "sendText" | "sendGoalCommand";
  text: string;
  attachments: readonly AttachmentRef[];
  config?: ComposerRestoreRequest["config"];
}

/** What the composer gets back for a queued item; null for a missing item or a queued /compact. */
export function resolveQueuedComposerRestore(
  snapshot: ConversationSnapshot,
  queueItemId: string,
): QueuedComposerRestoreTarget | null {
  const item = snapshot.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
  if (!item || item.kind === "compact") return null;
  const config = {
    ...(item.mode ? { mode: item.mode } : {}),
    ...(typeof item.planEnabled === "boolean" ? { planEnabled: item.planEnabled } : {}),
    ...(item.modelSelection ? { modelSelection: item.modelSelection } : {}),
  };
  return {
    baseRevision: snapshot.revision,
    queueItemId,
    sourceCommandId: item.sourceCommandId,
    inputKind: item.kind,
    text: v4QueuedCommandText(item.kind, item.text),
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    ...(Object.keys(config).length > 0 ? { config } : {}),
  };
}

/**
 * The composer is restored only when this client's delete removed the item (accepted, or a
 * duplicate of that same command). A no-op means the item already ran or was removed, so restoring
 * it would duplicate a prompt the runtime consumed.
 */
export function shouldRestoreQueuedComposerFromAck(status: CommandAck["status"]): boolean {
  return status === "accepted" || status === "duplicate";
}

/**
 * Canceling a queued follow-up returns its text and attachments to the composer only when the composer
 * is free (no draft and no send or restore in flight); otherwise the item is just removed (row 1876).
 */
export function shouldReturnCanceledQueueItemToComposer(draft: { hasContent: boolean; busy: boolean }): boolean {
  return !draft.hasContent && !draft.busy;
}
