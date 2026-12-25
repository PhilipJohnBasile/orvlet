// File lock, validated atomic persistence, cross-process active dispatch leases, locked orphan
// recovery, and on-device attention storage for the proactive watcher (specs/proactive-watcher.md).
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { atomicWritePrivateTextFile, withFileLock as sharedWithFileLock } from "@orvlet/shared/node";
import {
  boundProactiveWatcherDispatchError,
  finalizeProactiveWatcherPendingBrief,
  formatProactiveWatcherUncertainError,
  proactiveWatcherActionIdempotencyKey,
  proactiveWatcherFileSchema,
  recordProactiveWatcherAnsweredAction,
  type ProactiveWatcherFile,
  type ProactiveWatcherPendingAction,
  type ProactiveWatcherRoom,
  type ProactiveWatcherSourceItem,
} from "@orvlet/shared/proactive-watcher";
import { emptyAttentionModel, learnAttention, scoreAttention, type AttentionModel } from "@orvlet/shared/proactiveAttention";
import type { ProactiveWatcherAnswerView, ProactiveWatcherView } from "./proactiveWatcher.js";
import { isActionOutcomeUncertain } from "./proactiveWatcherActionExecutor.js";
import { createProactiveWatcherLeaseCoordinator } from "./proactiveWatcherLeases.js";

const MAX_WATCHER_FILE_BYTES = 512 * 1024;
export const RECENT_BRIEF_ITEMS_MAX = 50;
const DEFAULT_FILE_LOCK_MAX_WAIT_MS = 10_000;

/** Latched uncertain outcomes when post-send persistence fails, keyed by `${resolvedFilePath}\u0000${actionId}`. */
const UNCERTAIN_DISPATCH_LATCH = new Map<string, string>();

const INTERRUPTED_DISPATCH_MESSAGE =
  "A previous send attempt was interrupted before completion could be recorded; automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it.";

export type RecentAttentionItem = { item: ProactiveWatcherSourceItem; score: number; reasons: string[]; rating?: "useful" | "not-useful" };
export type AttentionFile = { version: 1; model: AttentionModel; recent: RecentAttentionItem[] };
export type ReconciledWatcherRead = { file: ProactiveWatcherFile | null; error?: string; activeIds: Set<string>; activeBrief?: boolean; pendingBriefError?: string };

export function createProactiveWatcherStateStore(params: {
  filePath: string;
  now: () => number;
  lockMaxWaitMs?: number;
  isBriefDelivered?: (room: ProactiveWatcherRoom, idempotencyKey: string) => Promise<boolean>;
}) {
  const { filePath, now, lockMaxWaitMs = DEFAULT_FILE_LOCK_MAX_WAIT_MS, isBriefDelivered } = params;
  const resolvedPath = resolve(filePath);
  const attentionPath = join(dirname(resolvedPath), "proactive-attention.json");
  const leases = createProactiveWatcherLeaseCoordinator(resolvedPath);
  const { dispatchKey, writeDispatchLease, clearDispatchLease, removeOrphanDispatchLease, isEntryActivelyDispatching, claimBriefLeaseLocked, releaseBriefLease, hasActiveBriefLease } = leases;

  async function withFileLock<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await sharedWithFileLock(resolvedPath, work, { lockMaxWaitMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ORVLET_FILE_LOCK_TIMEOUT") {
        throw Object.assign(new Error("The proactive watcher state file is busy; try again in a moment."), {
          code: "ORVLET_FILE_LOCK_TIMEOUT",
          cause: error,
        });
      }
      throw error;
    }
  }

  async function read(): Promise<{ file: ProactiveWatcherFile | null; error?: string }> {
    let raw: string;
    try {
      const buffer = await readFile(filePath);
      if (buffer.byteLength > MAX_WATCHER_FILE_BYTES) {
        return { file: null, error: "The proactive watcher file is larger than 512 KiB. Nothing is changed until you fix or remove it." };
      }
      raw = buffer.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null };
      return { file: null, error: "The proactive watcher file cannot be read. Nothing is changed until you fix or remove it." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { file: null, error: "The proactive watcher file is not valid JSON. Nothing is changed until you fix or remove it." };
    }
    const result = proactiveWatcherFileSchema.safeParse(parsed);
    if (!result.success) {
      return { file: null, error: `The proactive watcher file is invalid: ${result.error.issues[0]?.message ?? "unknown error"}. Nothing is changed until you fix or remove it.` };
    }
    return { file: result.data };
  }

  async function write(file: ProactiveWatcherFile): Promise<void> {
    const validated = proactiveWatcherFileSchema.parse(file);
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_WATCHER_FILE_BYTES) {
      throw new Error("The proactive watcher file would exceed 512 KiB; nothing was written.");
    }
    await atomicWritePrivateTextFile(filePath, serialized);
  }

  /** Must run inside `withFileLock`: always reads fresh state before reconciling orphaned dispatches. */
  async function reconcileLocked(): Promise<ReconciledWatcherRead> {
    const loaded = await read();
    const activeIds = new Set<string>();
    if (loaded.error || !loaded.file) return { ...loaded, activeIds };
    let changed = false;
    const stamp = now();
    let workingFile = loaded.file;
    let activeBrief = false;
    let pendingBriefError: string | undefined;
    if (workingFile.pendingBrief) {
      if (await hasActiveBriefLease()) {
        activeBrief = true;
      } else if (workingFile.lastBriefDate === workingFile.pendingBrief.localDate) {
        const { pendingBrief: _done, ...rest } = workingFile;
        workingFile = rest;
        changed = true;
      } else if (isBriefDelivered) {
        try {
          const delivered = await isBriefDelivered(workingFile.pendingBrief.room, workingFile.pendingBrief.idempotencyKey);
          if (delivered) {
            workingFile = finalizeProactiveWatcherPendingBrief({ file: workingFile, pendingBrief: workingFile.pendingBrief, now: stamp });
            changed = true;
          } else {
            const { pendingBrief: _undelivered, ...rest } = workingFile;
            workingFile = rest;
            changed = true;
          }
        } catch (error) {
          pendingBriefError = `Could not verify whether the staged morning brief was already posted to Work chat (${error instanceof Error ? error.message : String(error)}).`;
        }
      }
    }
    const pendingActions: ProactiveWatcherPendingAction[] = [];
    for (const entry of workingFile.pendingActions) {
      if (entry.dispatch?.state === "in_flight") {
        if (await isEntryActivelyDispatching(entry)) {
          activeIds.add(entry.id);
          pendingActions.push(entry);
          continue;
        }
        changed = true;
        await removeOrphanDispatchLease(entry.id);
        const errorText = boundProactiveWatcherDispatchError(
          UNCERTAIN_DISPATCH_LATCH.get(dispatchKey(entry.id)) ?? entry.dispatch.error ?? INTERRUPTED_DISPATCH_MESSAGE,
        );
        pendingActions.push({
          ...entry,
          dispatch: { state: "uncertain", idempotencyKey: entry.dispatch.idempotencyKey, startedAt: entry.dispatch.startedAt, updatedAt: stamp, error: errorText },
        });
        continue;
      }
      pendingActions.push(entry);
    }
    const extra = { ...(activeBrief ? { activeBrief: true } : {}), ...(pendingBriefError ? { pendingBriefError } : {}) };
    if (!changed) return { file: workingFile, activeIds, ...extra };
    const reconciled: ProactiveWatcherFile = { ...workingFile, pendingActions, updatedAt: stamp };
    try {
      await write(reconciled);
      for (const entry of reconciled.pendingActions) {
        if (entry.dispatch?.state === "uncertain") UNCERTAIN_DISPATCH_LATCH.delete(dispatchKey(entry.id));
      }
    } catch {
      // Keep reconciled view in memory when disk is temporarily unwritable.
    }
    return { file: reconciled, activeIds, ...extra };
  }

  async function readAndReconcile(): Promise<ReconciledWatcherRead> {
    const quick = await read();
    if (quick.error || !quick.file) return { ...quick, activeIds: new Set<string>() };
    if (!quick.file.pendingBrief && !quick.file.pendingActions.some((entry) => entry.dispatch?.state === "in_flight")) {
      return { file: quick.file, activeIds: new Set<string>() };
    }
    return withFileLock(() => reconcileLocked());
  }

  async function beginDispatchLocked(file: ProactiveWatcherFile, candidate: ProactiveWatcherPendingAction, stamp: number) {
    const idempotencyKey = proactiveWatcherActionIdempotencyKey(candidate);
    const ownerToken = randomUUID();
    await writeDispatchLease(candidate.id, ownerToken, stamp);
    const actionInFlight: ProactiveWatcherPendingAction = {
      ...candidate,
      dispatch: { state: "in_flight", idempotencyKey, startedAt: stamp, updatedAt: stamp, ownerPid: process.pid, ownerToken },
    };
    try {
      await write({ ...file, pendingActions: file.pendingActions.map((entry) => (entry.id === candidate.id ? actionInFlight : entry)), updatedAt: stamp });
    } catch (error) {
      await clearDispatchLease(candidate.id, ownerToken);
      throw error;
    }
    return { action: actionInFlight, room: file.room!, idempotencyKey, ownerToken, startedAt: stamp };
  }

  async function readAttention(): Promise<AttentionFile> {
    try {
      const parsed = JSON.parse(await readFile(attentionPath, "utf8")) as Partial<AttentionFile>;
      if (parsed.version === 1 && parsed.model && Array.isArray(parsed.recent)) return parsed as AttentionFile;
    } catch {
      // Missing or unreadable: start empty; the next write replaces it.
    }
    return { version: 1, model: emptyAttentionModel(), recent: [] };
  }

  async function appendRecentAttention(rated: readonly RecentAttentionItem[]): Promise<void> {
    if (rated.length === 0) return;
    await sharedWithFileLock(
      attentionPath,
      async () => {
        const attention = await readAttention();
        const existingIds = new Set(attention.recent.map((entry) => entry.item.id));
        const deduped = rated.filter((entry) => !existingIds.has(entry.item.id));
        if (deduped.length === 0) return;
        await atomicWritePrivateTextFile(attentionPath, `${JSON.stringify({ ...attention, recent: [...attention.recent, ...deduped].slice(-RECENT_BRIEF_ITEMS_MAX) })}\n`);
      },
      { lockMaxWaitMs },
    );
  }

  async function attentionView(): Promise<NonNullable<ProactiveWatcherView["attention"]>> {
    const file = await readAttention();
    return {
      ...scoreAttention(file.model),
      recent: file.recent.slice().reverse().map((entry) => ({
        id: entry.item.id,
        source: entry.item.source,
        title: entry.item.title,
        score: entry.score,
        reasons: entry.reasons,
        ...(entry.rating ? { rating: entry.rating } : {}),
      })),
    };
  }

  async function recordItemRating(itemId: string | undefined, useful: boolean, atTime: number): Promise<void> {
    if (!itemId) return;
    try {
      await sharedWithFileLock(
        attentionPath,
        async () => {
          const attention = await readAttention();
          const entry = attention.recent.find((candidate) => candidate.item.id === itemId);
          if (entry && !entry.rating) {
            entry.rating = useful ? "useful" : "not-useful";
            attention.model = learnAttention(attention.model, entry.item, useful, atTime);
            await atomicWritePrivateTextFile(attentionPath, `${JSON.stringify(attention)}\n`);
          }
        },
        { lockMaxWaitMs },
      );
    } catch {
      // Best-effort local attention update.
    }
  }

  async function completeDispatch(params: {
    action: ProactiveWatcherPendingAction;
    room: ProactiveWatcherRoom;
    idempotencyKey: string;
    ownerToken: string;
    startedAt: number;
    executeAction: (action: ProactiveWatcherPendingAction, context: { room: ProactiveWatcherRoom; idempotencyKey: string }) => Promise<void>;
  }): Promise<ProactiveWatcherAnswerView> {
    const actionId = params.action.id;
    try {
      let dispatchError: unknown = null;
      let sent = false;
      try {
        await params.executeAction(params.action, { room: params.room, idempotencyKey: params.idempotencyKey });
        sent = true;
      } catch (error) {
        dispatchError = error;
      }
      if (sent) {
        const postSendMessage =
          "The action was sent, but the proactive watcher file could not be updated; automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it.";
        UNCERTAIN_DISPATCH_LATCH.set(dispatchKey(actionId), postSendMessage);
        try {
          await withFileLock(async () => {
            const after = await read();
            if (!after.file) throw new Error(after.error ?? postSendMessage);
            const stamp = now();
            await write({
              ...after.file,
              answeredActionIds: recordProactiveWatcherAnsweredAction(after.file.answeredActionIds, actionId),
              pendingActions: after.file.pendingActions.filter((entry) => entry.id !== actionId),
              updatedAt: stamp,
            });
            await clearDispatchLease(actionId, params.ownerToken);
          });
          UNCERTAIN_DISPATCH_LATCH.delete(dispatchKey(actionId));
          await recordItemRating(params.action.itemId, true, now());
          return { ok: true, approved: true };
        } catch {
          return { ok: false, approved: false, message: postSendMessage };
        }
      }

      const rawMessage = dispatchError instanceof Error ? dispatchError.message : "The action failed.";
      if (isActionOutcomeUncertain(dispatchError)) {
        const uncertainMessage = formatProactiveWatcherUncertainError(rawMessage);
        UNCERTAIN_DISPATCH_LATCH.set(dispatchKey(actionId), uncertainMessage);
        try {
          await withFileLock(async () => {
            const after = await read();
            if (!after.file) throw new Error(after.error ?? uncertainMessage);
            const stamp = now();
            await write({
              ...after.file,
              pendingActions: after.file.pendingActions.map((entry) =>
                entry.id === actionId
                  ? { ...entry, dispatch: { state: "uncertain" as const, idempotencyKey: params.idempotencyKey, startedAt: params.startedAt, updatedAt: stamp, error: uncertainMessage } }
                  : entry,
              ),
              updatedAt: stamp,
            });
            await clearDispatchLease(actionId, params.ownerToken);
          });
          UNCERTAIN_DISPATCH_LATCH.delete(dispatchKey(actionId));
        } catch {
          // Keep in-memory latch + persisted in_flight record so retries stay blocked.
        }
        return { ok: false, approved: false, message: uncertainMessage };
      }

      try {
        await withFileLock(async () => {
          const after = await read();
          if (!after.file) return;
          const stamp = now();
          await write({
            ...after.file,
            pendingActions: after.file.pendingActions.map((entry) => {
              if (entry.id !== actionId || entry.dispatch?.state !== "in_flight") return entry;
              if (entry.dispatch.ownerToken && entry.dispatch.ownerToken !== params.ownerToken) return entry;
              const { dispatch: _cleared, ...rest } = entry;
              return rest;
            }),
            updatedAt: stamp,
          });
          await clearDispatchLease(actionId, params.ownerToken);
        });
      } catch {
        // If rollback cannot be written, `in_flight` remains on disk and fails closed.
      }
      return { ok: false, approved: false, message: rawMessage };
    } finally {
      await clearDispatchLease(actionId, params.ownerToken);
    }
  }

  return {
    withFileLock,
    claimBriefLeaseLocked,
    releaseBriefLease,
    hasActiveBriefLease,
    beginDispatchLocked,
    completeDispatch,
    read,
    write,
    reconcileLocked,
    readAndReconcile,
    readAttention,
    appendRecentAttention,
    attentionView,
    recordItemRating,
    getLatch: (actionId: string) => UNCERTAIN_DISPATCH_LATCH.get(dispatchKey(actionId)),
    clearLatch: (actionId: string) => {
      UNCERTAIN_DISPATCH_LATCH.delete(dispatchKey(actionId));
    },
    latchedErrorsForFile: (file: ProactiveWatcherFile | null) => {
      const map = new Map<string, string>();
      for (const entry of file?.pendingActions ?? []) {
        const latched = UNCERTAIN_DISPATCH_LATCH.get(dispatchKey(entry.id));
        if (latched) map.set(entry.id, latched);
      }
      return map;
    },
  };
}
