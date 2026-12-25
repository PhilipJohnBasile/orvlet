// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Durable, hash-chained journal for the role and budget policy core (specs/role-budget-administration.md,
 * "Persistence slice"). Node only. Every admitted command is validated, applied to a clone of the
 * state, appended and fsynced, and only then becomes visible. Restart replays the journal through the
 * same pure core and must reproduce every journaled outcome and id.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rm, truncate } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  addPerson,
  admitRun,
  cancelReservation,
  clearBudget,
  createPolicyState,
  decideRequest,
  grantRole,
  requestAccess,
  reserve,
  revokeGrant,
  setBudget,
  setGroupMembership,
  setRunReservation,
  settle,
  withdrawRequest,
  type PolicyState,
  type Role,
  type ScopeRef,
} from "./role-budget-policy.js";

const JOURNAL_FILE = "role-budget-journal.jsonl";
const LOCK_FILE = "role-budget-journal.lock";
const GENESIS_HASH = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/u;

const id = z.string().min(1).max(200);
const role = z.enum(["viewer", "member", "admin", "owner"]);
const scopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workspace") }),
  z.strictObject({ kind: z.literal("group"), id }),
  z.strictObject({ kind: z.literal("user"), id }),
]);
const subjectSchema = z.strictObject({ kind: z.enum(["user", "group"]), id });
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const roleBudgetCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bootstrapOwner"), userId: id, name: z.string().min(1).max(80).optional() }),
  z.strictObject({ type: z.literal("addPerson"), actorId: id, personId: id, name: z.string().min(1).max(80) }),
  z.strictObject({ type: z.literal("setGroupMembership"), actorId: id, groupId: id, userId: id, member: z.boolean() }),
  z.strictObject({ type: z.literal("grant"), actorId: id, subject: subjectSchema, scope: scopeSchema, role }),
  z.strictObject({ type: z.literal("revoke"), actorId: id, grantId: id }),
  z.strictObject({ type: z.literal("requestAccess"), requesterId: id, scope: scopeSchema, role }),
  z.strictObject({ type: z.literal("decideRequest"), actorId: id, requestId: id, approve: z.boolean() }),
  z.strictObject({ type: z.literal("withdrawRequest"), actorId: id, requestId: id }),
  z.strictObject({ type: z.literal("setBudget"), actorId: id, scope: scopeSchema, limit: amount }),
  z.strictObject({ type: z.literal("clearBudget"), actorId: id, scope: scopeSchema }),
  z.strictObject({ type: z.literal("setRunReservation"), actorId: id, tokens: amount.positive() }),
  z.strictObject({ type: z.literal("reserve"), userId: id, amount: amount.positive() }),
  z.strictObject({ type: z.literal("admitRun"), userId: id, amount: amount.positive(), key: id }),
  z.strictObject({ type: z.literal("settle"), reservationId: id, actualAmount: amount, unreported: z.boolean().optional() }),
  z.strictObject({ type: z.literal("cancel"), reservationId: id }),
]);
export type RoleBudgetCommand = z.infer<typeof roleBudgetCommandSchema>;

const journalBodySchema = z.strictObject({
  seq: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  command: roleBudgetCommandSchema,
  outcome: z.enum(["allowed", "denied"]),
  reason: z.string().optional(),
  id: z.string().optional(),
});
const journalLineSchema = z.strictObject({
  seq: z.number().int().positive(),
  prevHash: z.string().regex(HEX64),
  hash: z.string().regex(HEX64),
  body: journalBodySchema,
});
type JournalBody = z.infer<typeof journalBodySchema>;

export type RoleBudgetSubmitResult = {
  seq: number;
  outcome: "allowed" | "denied";
  reason?: string;
  /** Reservation, request or grant id created by an allowed command. */
  id?: string;
};

export class RoleBudgetStoreError extends Error {
  constructor(
    readonly code:
      | "role_budget_journal_corrupt"
      | "role_budget_command_invalid"
      | "role_budget_store_closed"
      | "role_budget_store_locked",
    message: string,
  ) {
    super(message);
    this.name = "RoleBudgetStoreError";
  }
}

export interface RoleBudgetStore {
  /** Admit one command. Calls run strictly in order; the result is returned after the journal is fsynced. */
  submit(at: number, command: unknown): Promise<RoleBudgetSubmitResult>;
  /** Read-only view of the current state. Callers must not mutate it. */
  snapshot(): Readonly<PolicyState>;
  close(): Promise<void>;
}

function hashOf(prevHash: string, body: JournalBody): string {
  return createHash("sha256").update(`${prevHash}\n${JSON.stringify(body)}`).digest("hex");
}

function toOutcome(decision: { ok: true } | { ok: false; reason: string }): { outcome: "allowed" | "denied"; reason?: string } {
  return decision.ok ? { outcome: "allowed" } : { outcome: "denied", reason: decision.reason };
}

/** Applies one command to the state. Pure apart from the state mutation; deterministic for (at, command). */
export function applyRoleBudgetCommand(
  state: PolicyState,
  at: number,
  command: RoleBudgetCommand,
): { outcome: "allowed" | "denied"; reason?: string; id?: string } {
  switch (command.type) {
    case "bootstrapOwner": {
      if (state.grants.size > 0) {
        state.audit.push({
          seq: state.nextSeq++,
          at,
          actorId: command.userId,
          action: "role.bootstrap",
          target: "workspace",
          outcome: "denied",
          reason: "Workspace already has grants.",
        });
        return { outcome: "denied", reason: "Workspace already has grants." };
      }
      const grantId = `grant-root-${state.nextSeq}`;
      state.grants.set(grantId, {
        id: grantId,
        subject: { kind: "user", id: command.userId },
        scope: { kind: "workspace" },
        role: "owner",
      });
      state.people.set(command.userId, { id: command.userId, name: command.name ?? "Owner" });
      state.audit.push({
        seq: state.nextSeq++,
        at,
        actorId: command.userId,
        action: "role.bootstrap",
        target: "workspace",
        outcome: "allowed",
        before: "none",
        after: "owner",
      });
      return { outcome: "allowed", id: grantId };
    }
    case "addPerson":
      return toOutcome(addPerson(state, at, command.actorId, { id: command.personId, name: command.name }));
    case "setGroupMembership":
      return toOutcome(setGroupMembership(state, at, command.actorId, command.groupId, command.userId, command.member));
    case "grant":
      return toOutcome(grantRole(state, at, command.actorId, { subject: command.subject, scope: command.scope as ScopeRef, role: command.role as Role }));
    case "revoke":
      return toOutcome(revokeGrant(state, at, command.actorId, command.grantId));
    case "requestAccess": {
      const result = requestAccess(state, at, command.requesterId, command.scope as ScopeRef, command.role as Role);
      return result.ok ? { outcome: "allowed", id: result.requestId } : { outcome: "denied", reason: result.reason };
    }
    case "decideRequest":
      return toOutcome(decideRequest(state, at, command.actorId, command.requestId, command.approve));
    case "withdrawRequest":
      return toOutcome(withdrawRequest(state, at, command.actorId, command.requestId));
    case "setBudget":
      return toOutcome(setBudget(state, at, command.actorId, command.scope as ScopeRef, command.limit));
    case "setRunReservation":
      return toOutcome(setRunReservation(state, at, command.actorId, command.tokens));
    case "clearBudget":
      return toOutcome(clearBudget(state, at, command.actorId, command.scope as ScopeRef));
    case "admitRun": {
      const result = admitRun(state, at, command.userId, command.amount, command.key);
      return result.ok ? { outcome: "allowed", id: result.reservationId } : { outcome: "denied", reason: result.reason };
    }
    case "reserve": {
      const result = reserve(state, at, command.userId, command.amount);
      return result.ok ? { outcome: "allowed", id: result.reservationId } : { outcome: "denied", reason: result.reason };
    }
    case "settle":
      return toOutcome(settle(state, at, command.reservationId, command.actualAmount, { unreported: command.unreported === true }));
    case "cancel":
      return toOutcome(cancelReservation(state, at, command.reservationId));
  }
}

function parseJournal(text: string): { records: z.infer<typeof journalLineSchema>[]; validBytes: number } {
  const records: z.infer<typeof journalLineSchema>[] = [];
  let offset = 0;
  // A trailing segment without a newline is an unacknowledged torn write: it is dropped by the caller.
  const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
  for (const line of complete.split("\n")) {
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new RoleBudgetStoreError("role_budget_journal_corrupt", `Journal line ${records.length + 1} is not JSON.`);
    }
    const result = journalLineSchema.safeParse(parsed);
    if (!result.success) {
      throw new RoleBudgetStoreError("role_budget_journal_corrupt", `Journal line ${records.length + 1} failed schema validation.`);
    }
    records.push(result.data);
    offset += Buffer.byteLength(line, "utf8") + 1;
  }
  return { records, validBytes: offset };
}

/**
 * Opens (or creates) the journal in `dir`, verifies the hash chain, drops a torn trailing write and
 * replays every record through the policy core. Fails closed on any inconsistency.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user, so it is alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes the single-writer lock. An existing lock is reclaimed only when its holder pid no longer exists.
 * A lock held by a live process (including this one) fails closed.
 */
async function acquireLock(dir: string): Promise<{ path: string; token: string }> {
  const path = join(dir, LOCK_FILE);
  const token = randomBytes(16).toString("hex");
  const payload = `${JSON.stringify({ pid: process.pid, token })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.write(payload);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { path, token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holderPid = Number.NaN;
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown };
        holderPid = typeof parsed.pid === "number" ? parsed.pid : Number.NaN;
      } catch {
        holderPid = Number.NaN;
      }
      if (Number.isInteger(holderPid) && holderPid > 0 && isProcessAlive(holderPid)) {
        throw new RoleBudgetStoreError("role_budget_store_locked", "Role and budget journal is locked by a live process.");
      }
      // Holder is gone or the lock is unreadable: reclaim once and retry the exclusive create.
      await rm(path, { force: true });
    }
  }
  throw new RoleBudgetStoreError("role_budget_store_locked", "Role and budget journal lock could not be acquired.");
}

/**
 * Opens the store, waiting up to `waitMs` while another live process (another window's Local Host)
 * holds the single-writer lock for its own short operation. It never steals a live lock.
 */
export async function openRoleBudgetStoreWaiting(
  options: { dir: string; workspaceId: string },
  waitMs = 5_000,
): Promise<RoleBudgetStore> {
  const deadline = Date.now() + waitMs;
  let pause = 10;
  for (;;) {
    try {
      return await openRoleBudgetStore(options);
    } catch (error) {
      if (!(error instanceof RoleBudgetStoreError) || error.code !== "role_budget_store_locked" || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
      pause = Math.min(pause * 2, 200);
    }
  }
}

export async function openRoleBudgetStore(options: { dir: string; workspaceId: string }): Promise<RoleBudgetStore> {
  await mkdir(options.dir, { recursive: true, mode: 0o700 });
  const lock = await acquireLock(options.dir);
  try {
    return await openLockedStore(options, lock);
  } catch (error) {
    await rm(lock.path, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function openLockedStore(
  options: { dir: string; workspaceId: string },
  lock: { path: string; token: string },
): Promise<RoleBudgetStore> {
  const file = join(options.dir, JOURNAL_FILE);
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const { records, validBytes } = parseJournal(text);
  if (validBytes < Buffer.byteLength(text, "utf8")) {
    await truncate(file, validBytes);
  }

  const state = createPolicyState(options.workspaceId);
  let prevHash = GENESIS_HASH;
  records.forEach((record, index) => {
    const expectedSeq = index + 1;
    if (record.seq !== expectedSeq || record.prevHash !== prevHash) {
      throw new RoleBudgetStoreError("role_budget_journal_corrupt", `Journal record ${expectedSeq} breaks the sequence or hash chain.`);
    }
    if (hashOf(prevHash, record.body) !== record.hash) {
      throw new RoleBudgetStoreError("role_budget_journal_corrupt", `Journal record ${expectedSeq} hash does not match its body.`);
    }
    const replayed = applyRoleBudgetCommand(state, record.body.at, record.body.command);
    if (replayed.outcome !== record.body.outcome || replayed.id !== record.body.id) {
      throw new RoleBudgetStoreError("role_budget_journal_corrupt", `Journal record ${expectedSeq} replays to a different outcome.`);
    }
    prevHash = record.hash;
  });

  let closed = false;
  let current: PolicyState = state;
  let tail = prevHash;
  let journaledCount = records.length;
  let queue: Promise<unknown> = Promise.resolve();

  async function append(body: JournalBody): Promise<string> {
    const hash = hashOf(tail, body);
    const line = `${JSON.stringify({ seq: body.seq, prevHash: tail, hash, body })}\n`;
    const handle = await open(file, "a", 0o600);
    try {
      await handle.write(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return hash;
  }

  return {
    submit(at, command) {
      const run = async (): Promise<RoleBudgetSubmitResult> => {
        if (closed) throw new RoleBudgetStoreError("role_budget_store_closed", "Role and budget store is closed.");
        const parsedAt = z.number().int().nonnegative().safeParse(at);
        const parsed = roleBudgetCommandSchema.safeParse(command);
        if (!parsedAt.success || !parsed.success) {
          throw new RoleBudgetStoreError("role_budget_command_invalid", "Role and budget command failed validation.");
        }
        const seq = journaledCount + 1;
        const next = structuredClone(current);
        const result = applyRoleBudgetCommand(next, parsedAt.data, parsed.data);
        const body: JournalBody = {
          seq,
          at: parsedAt.data,
          command: parsed.data,
          outcome: result.outcome,
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
          ...(result.id !== undefined ? { id: result.id } : {}),
        };
        tail = await append(body);
        journaledCount += 1;
        current = next;
        return { seq, outcome: result.outcome, ...(result.reason !== undefined ? { reason: result.reason } : {}), ...(result.id !== undefined ? { id: result.id } : {}) };
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    snapshot() {
      return current;
    },
    async close() {
      await queue;
      if (closed) return;
      closed = true;
      // Release the lock only if it still belongs to this store.
      try {
        const held = JSON.parse(await readFile(lock.path, "utf8")) as { token?: unknown };
        if (held.token === lock.token) await rm(lock.path, { force: true });
      } catch {
        // Lock already gone or unreadable: nothing of ours left to release.
      }
    },
  };

}
