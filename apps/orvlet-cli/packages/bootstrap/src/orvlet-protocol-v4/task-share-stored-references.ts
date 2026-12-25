import { storedTaskShareRef, type TaskShareResolvedAttachmentInfo } from "@orvlet/shared/task-share-history";
import type { UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import type { V4GatewayHost } from "./v4-gateway-leaf-host-contract.js";

export interface StoredTaskShareRow {
  row: UserInputRow;
  resolved: Map<string, TaskShareResolvedAttachmentInfo>;
}

/**
 * Transient sharing metadata only. Persisted FileParts stay with the existing attachment owner;
 * canonical same-session artifacts win, and the owner's exact legacy recovery is the only other
 * admissible source. No path or recovery target enters the reader projection.
 */
export async function resolveStoredTaskShareRow(
  host: V4GatewayHost,
  publisher: Pick<ConversationTopicPublisher, "getMessageIdForRow">,
  sessionId: string,
  row: UserInputRow,
  attachmentIndices: readonly number[],
): Promise<StoredTaskShareRow> {
  if (!host.resolveSessionStoredAttachmentReferences) {
    return { row, resolved: new Map() };
  }
  const messageId = publisher.getMessageIdForRow(row.rowId);
  const references = messageId
    ? await host.resolveSessionStoredAttachmentReferences(sessionId, {
        messageId,
        attachmentIndices,
      })
    : [];
  const selected = new Set(attachmentIndices);
  const byIndex = new Map<number, (typeof references)[number]>();
  for (const reference of references) {
    if (
      !selected.has(reference.attachmentIndex) ||
      byIndex.has(reference.attachmentIndex) ||
      (reference.available !== false &&
        (!reference.ref || !storedTaskShareRef(reference.ref, sessionId)))
    ) {
      throw new Error("Invalid stored attachment metadata.");
    }
    byIndex.set(reference.attachmentIndex, reference);
  }
  const resolved = new Map<string, TaskShareResolvedAttachmentInfo>();
  const nextRow: UserInputRow = {
    ...row,
    attachments: row.attachments?.map((attachment, attachmentIndex) => {
      if (!selected.has(attachmentIndex)) return attachment;
      const reference = byIndex.get(attachmentIndex);
      if (!reference) {
        // No owner-proven resolution: keep the part out of the reader projection.
        return { ...attachment, ref: "", previewRef: undefined };
      }
      if (reference.available === false || !reference.ref) {
        resolved.set(`r${row.rowId}-${attachmentIndex}`, {
          available: false,
          ...(reference.bytes === undefined ? {} : { bytes: reference.bytes }),
        });
        return { ...attachment, ref: "", previewRef: undefined };
      }
      resolved.set(`r${row.rowId}-${attachmentIndex}`, {
        available: true,
        ...(reference.bytes === undefined ? {} : { bytes: reference.bytes }),
        ...(reference.provenance ? { provenance: reference.provenance } : {}),
        ...(reference.prepared ? { prepared: true } : {}),
      });
      return {
        ...attachment,
        ref: reference.ref,
        previewRef: reference.ref,
        mime: reference.mime,
        ...(reference.bytes !== undefined ? { bytes: reference.bytes } : {}),
      };
    }),
  };
  return { row: nextRow, resolved };
}
