import type { QueueItem } from "@orvlet/shared/orvlet-protocol-v4";

// The projection may read the public lease. The private proof stays with the command owner.
export const QUEUE_EDIT_PREFIX = "orvlet-edit:";

export function projectedQueueEditLock(id: string | undefined): QueueItem["editLock"] {
  if (!id?.startsWith(QUEUE_EDIT_PREFIX)) return undefined;
  try {
    const value: unknown = JSON.parse(id.slice(QUEUE_EDIT_PREFIX.length));
    if (!Array.isArray(value) || value.length !== 4) return undefined;
    const [editorId, leaseId, lockedAt, expiresAt] = value;
    if (
      typeof editorId !== "string" ||
      typeof leaseId !== "string" ||
      !Number.isSafeInteger(lockedAt) ||
      !Number.isSafeInteger(expiresAt)
    )
      return undefined;
    return { editorId, leaseId, lockedAt, expiresAt };
  } catch {
    return undefined;
  }
}
