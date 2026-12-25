import type {
  CommandEnvelope,
  CommandPayloadMap,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { V4CommandCoreHost, V4SessionRecordView } from "./commands/types.js";
import { QUEUE_EDIT_PREFIX } from "./queue-edit-projection.js";
import { requireRecord } from "./commands/record-access.js";

export const QUEUE_EDIT_LEASE_MS = 120_000;
type Owner = CommandPayloadMap["lockQueueItemEdit"];
type Reservation = {
  id: string;
  client: string;
  leaseProof: string;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  settling: boolean;
};

// The runtime reservation is authoritative. This index only holds its expiry and the
// client allowed to settle it. Never resolve an old timer against a replacement record.
const timers = new WeakMap<V4SessionRecordView, Map<string, Reservation>>();

export class QueueEditLockedError extends Error {
  readonly reasonCode = "guard.queueItemEditLocked";
  constructor() {
    super("The queued message is locked by another edit or the edit has expired.");
  }
}

export function isQueueEditActive(record: V4SessionRecordView, queueItemId: string): boolean {
  return timers.get(record)?.has(queueItemId) ?? false;
}

function arm(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  key: string,
  entry: Reservation,
  delay: number,
) {
  entry.timer = setTimeout(() => {
    if (
      host.getRecord(record.app.sessionId) !== record ||
      timers.get(record)?.get(key) !== entry ||
      entry.settling
    )
      return;
    entry.settling = true;
    void release(host, record, key, entry).catch(() => {
      host.logger?.warn?.("Queue edit expiry could not release the reservation");
    });
  }, delay);
  entry.timer.unref?.();
}

async function release(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  key: string,
  entry: Reservation,
) {
  if (entry.timer) clearTimeout(entry.timer);
  if (host.getRecord(record.app.sessionId) !== record || timers.get(record)?.get(key) !== entry)
    throw new QueueEditLockedError();
  try {
    const released = await record.app.releaseQueueItemReservation(key, entry.id, {
      traceContext: record.traceContext,
    });
    if (
      !released &&
      host.getQueueItem?.(record.app.sessionId, key)?.dispatch.reservationId === entry.id
    )
      throw new QueueEditLockedError();
  } catch (error) {
    entry.settling = false;
    arm(host, record, key, entry, 1000);
    throw error;
  }
  timers.get(record)?.delete(key);
  if (host.getRecord(record.app.sessionId) === record) {
    // The existing auto-drain path checks the hold and promotion lease again.
    await host.afterLegacyStateMutation?.(record, "queue_edit_released");
  }
}

export async function lockQueueItemEdit(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const { queueItemId: key, editorId, leaseId, leaseProof } = envelope.payload as Owner;
  const item = host.getQueueItem?.(record.app.sessionId, key);
  if (
    !item ||
    item.kind === "compact" ||
    item.delivery.admitted !== "queue" ||
    item.dispatch.state !== "queued" ||
    isQueueEditActive(record, key)
  )
    throw new QueueEditLockedError();
  const lockedAt = Date.now();
  const expiresAt = lockedAt + QUEUE_EDIT_LEASE_MS;
  const id = QUEUE_EDIT_PREFIX + JSON.stringify([editorId, leaseId, lockedAt, expiresAt]);
  const reservations = timers.get(record) ?? new Map<string, Reservation>();
  timers.set(record, reservations);
  const entry: Reservation = {
    id,
    client: envelope.clientId,
    leaseProof,
    expiresAt,
    settling: false,
  };
  reservations.set(key, entry);
  try {
    if (!(await record.app.reserveQueueItem(key, id, { traceContext: record.traceContext })))
      throw new QueueEditLockedError();
  } catch (error) {
    reservations.delete(key);
    throw error;
  }
  arm(host, record, key, entry, Math.max(0, expiresAt - Date.now()));
}

function claim(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  envelope: CommandEnvelope,
  owner: Owner,
  commit: boolean,
) {
  const entry = timers.get(record)?.get(owner.queueItemId);
  const item = host.getQueueItem?.(record.app.sessionId, owner.queueItemId);
  if (
    !entry ||
    entry.settling ||
    entry.client !== envelope.clientId ||
    entry.leaseProof !== owner.leaseProof ||
    (commit && Date.now() >= entry.expiresAt) ||
    item?.dispatch.state !== "reserved" ||
    item.dispatch.reservationId !== entry.id ||
    item.editLock?.editorId !== owner.editorId ||
    item.editLock.leaseId !== owner.leaseId
  )
    throw new QueueEditLockedError();
  entry.settling = true;
  if (entry.timer) clearTimeout(entry.timer);
  return entry;
}

export async function releaseQueueItemEdit(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<undefined> {
  const owner = envelope.payload as Owner;
  const record = requireRecord(host, envelope.sessionId);
  const entry = claim(host, record, envelope, owner, false);
  await release(host, record, owner.queueItemId, entry);
}

export async function editReservedQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
  record: V4SessionRecordView,
) {
  const payload = envelope.payload as CommandPayloadMap["editQueueItem"];
  const key = payload.queueItemId;
  if (!payload.editLock) {
    const item = host.getQueueItem?.(record.app.sessionId, key);
    if (isQueueEditActive(record, key) || (item && item.dispatch.state !== "queued"))
      throw new QueueEditLockedError();
    return record.app.editQueueItem(key, payload.newText);
  }
  const entry = claim(host, record, envelope, { queueItemId: key, ...payload.editLock }, true);
  try {
    return await record.app.editQueueItem(key, payload.newText);
  } finally {
    await release(host, record, key, entry);
  }
}
