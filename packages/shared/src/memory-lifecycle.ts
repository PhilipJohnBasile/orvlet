/**
 * Memory time travel, forgetting, backups and audit (row 2965, specs/memory-lifecycle.md). Four pieces over `GraphMemory`:
 * a hash-chained, append-only audit log of every memory change (tamper-evident: editing, dropping or reordering an
 * entry is detected); restore points (full snapshots with a SHA-256) that are verified before they are read or
 * recovered; time travel, which opens the latest restore point at or before a time as a separate read-only graph; and
 * audited forgetting (verified evidence needs an explicit override). Ported by design from an earlier project's
 * `audit.py`, `backups.py` and `forget.py` (MIT, owner-authored); the code is Orvlet's. Pure: the
 * caller persists the log and the points.
 */
import { createHash } from "node:crypto";
import { GraphMemory } from "./graph-memory.js";

export type AuditActor = "model" | "user" | "system";
export const AUDIT_GENESIS = "0".repeat(64);
export interface AuditEvent {
  seq: number;
  at: string;
  actor: AuditActor;
  action: string;
  subject: string | null;
  data: Record<string, unknown>;
  prev: string;
  hash: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const eventHash = (event: Omit<AuditEvent, "hash">) => sha256(canonical([event.prev, event.seq, event.at, event.actor, event.action, event.subject, event.data]));

export function appendAudit(log: AuditEvent[], entry: { actor: AuditActor; action: string; subject?: string | null; data?: Record<string, unknown>; at?: string }): AuditEvent {
  const action = entry.action.trim();
  if (!action) throw new Error("an audit event needs an action");
  const base = { seq: log.length + 1, at: entry.at ?? new Date().toISOString(), actor: entry.actor, action, subject: entry.subject ?? null, data: entry.data ?? {}, prev: log.at(-1)?.hash ?? AUDIT_GENESIS };
  const event: AuditEvent = { ...base, hash: eventHash(base) };
  log.push(event);
  return event;
}

export type AuditVerdict = { ok: true; length: number } | { ok: false; brokenAt: number; reason: string };
/** Walks the chain from the start; the first edited, dropped, reordered or re-linked entry is reported. */
export function verifyAudit(log: readonly AuditEvent[]): AuditVerdict {
  let previous = AUDIT_GENESIS;
  for (const [index, event] of log.entries()) {
    if (event.seq !== index + 1) return { ok: false, brokenAt: index + 1, reason: "sequence number does not follow the previous entry" };
    if (event.prev !== previous) return { ok: false, brokenAt: event.seq, reason: "entry does not link to the previous entry's hash" };
    const { hash, ...rest } = event;
    if (eventHash(rest) !== hash) return { ok: false, brokenAt: event.seq, reason: "entry content does not match its hash" };
    previous = hash;
  }
  return { ok: true, length: log.length };
}

export interface RestorePoint {
  id: string;
  label: string;
  createdAt: string;
  counts: { nodes: number; edges: number };
  sha256: string;
  snapshot: ReturnType<GraphMemory["snapshot"]>;
}
export const RESTORE_POINT_LIMIT = 10;

export function createRestorePoint(graph: GraphMemory, points: RestorePoint[], label: string, at = new Date().toISOString()): RestorePoint {
  const snapshot = graph.snapshot();
  const point: RestorePoint = {
    id: `restore:${points.length + 1}:${sha256(`${at}${label}`).slice(0, 8)}`, label: label.trim().slice(0, 120), createdAt: at,
    counts: { nodes: snapshot.nodes.length, edges: snapshot.edges.length }, sha256: sha256(canonical(snapshot)), snapshot,
  };
  points.push(point);
  while (points.length > RESTORE_POINT_LIMIT) points.shift();
  return point;
}

export function verifyRestorePoint(point: RestorePoint): boolean {
  return sha256(canonical(point.snapshot)) === point.sha256;
}

/** A fresh graph from a restore point; refuses a point whose content no longer matches its hash. */
export function recoverRestorePoint(point: RestorePoint): GraphMemory {
  if (!verifyRestorePoint(point)) throw new Error(`restore point ${point.id} does not match its checksum; it was changed after it was made`);
  return GraphMemory.restore(point.snapshot);
}

/** Time travel: the latest restore point made at or before the time, as a separate graph. The live graph is untouched. */
export function pointAsOf(points: readonly RestorePoint[], atIso: string): RestorePoint | null {
  const wanted = Date.parse(atIso);
  if (Number.isNaN(wanted)) throw new Error(`not a time: ${atIso}`);
  const eligible = points.filter((point) => Date.parse(point.createdAt) <= wanted);
  return eligible.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ?? null;
}

/** Removes a memory and writes who did it to the audit log; verified evidence needs an explicit override. */
export function forgetMemory(
  graph: GraphMemory, log: AuditEvent[], nodeId: string,
  options: { actor: AuditActor; allowVerified?: boolean; reason?: string; at?: string },
): { deleted: boolean; reason?: string; event?: AuditEvent } {
  const node = graph.getNode(nodeId);
  if (!node) return { deleted: false, reason: "not_found" };
  if (node.verified && !options.allowVerified) {
    appendAudit(log, { actor: options.actor, action: "forget_refused", subject: nodeId, data: { reason: "verified evidence", asked: options.reason ?? "" }, ...(options.at ? { at: options.at } : {}) });
    throw new Error("refusing to delete verified source evidence without an explicit override");
  }
  const result = graph.forget(nodeId, { allowVerified: options.allowVerified === true });
  const event = appendAudit(log, {
    actor: options.actor, action: "forget", subject: nodeId,
    data: { label: node.label, kind: node.kind, wasVerified: node.verified, removed: result.removed ?? null, reason: options.reason ?? "" }, ...(options.at ? { at: options.at } : {}),
  });
  return { deleted: result.deleted, event };
}
