// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md, "Git step checkpoints").
// The Host's tree port writes a commit object of the working folder through a temporary index and
// keeps it with a private ref; this module decides when, records the result as a session entry and
// keeps the capture off the critical path: it runs while the model answers and is awaited only
// before the next tool batch can change files.
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import type { SessionEntryInfo } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export const SESSION_ENTRY_GIT_STEP_CHECKPOINT = "runtime/git_step_checkpoint" as const;
export const GIT_CHECKPOINT_REF_ROOT = "refs/orvlet/checkpoints";

export type GitStepCheckpointKind = "turnStart" | "step";

/** A capture that has not finished after this long is ended and recorded as no checkpoint. */
export const GIT_CHECKPOINT_DEADLINE_MS = 10_000;
/** The next tool batch never waits longer than this for a checkpoint. */
export const GIT_CHECKPOINT_BATCH_WAIT_MS = 2_000;
/** No checkpoint when changed and untracked files total more than this (an upper bound of new object bytes). */
export const GIT_CHECKPOINT_MAX_NEW_BYTES = 64 * 1024 * 1024;
/** After the batch wait, how long an ended capture may take to stop before the batch goes on anyway. */
export const GIT_CHECKPOINT_ABORT_GRACE_MS = 500;

export interface GitStepCheckpointRecord {
  key: string;
  kind: GitStepCheckpointKind;
  userMessageId: string;
  toolMessageId?: string;
  createdAt: number;
  sequence: number;
  /** Present when a checkpoint was written. */
  git?: {
    root: string;
    scope: string;
    commit: string;
    head: string | null;
    ref: string;
    /** Orvlet's checkpoint store (absent in records of the first, in-repository format). */
    store?: string;
    skippedFiles: string[];
    skippedCredentialFiles?: string[];
  };
  /** Present when none was written. */
  unavailable?: "notGit" | "failed" | "off";
  reason?: string;
  durationMs: number;
}

interface Lane {
  chain: Promise<void>;
  sequence: number;
  /** Captures that are running now, so the next tool batch can end them. */
  running: Set<AbortController>;
  /** Captures with a sequence up to this one were abandoned before they started. */
  abandonedThrough: number;
}

const ABANDONED_REASON = `The checkpoint did not finish within ${GIT_CHECKPOINT_BATCH_WAIT_MS / 1000} s before the next step, so it was abandoned.`;
const TIMED_OUT_REASON = `The checkpoint did not finish within its ${GIT_CHECKPOINT_DEADLINE_MS / 1000} s limit.`;

const lanes = new WeakMap<AgentRuntimeInternal, Lane>();

/** A task id as one ref path segment (the Host deletes refs by the same rule). */
export function checkpointRefSegment(value: string): string {
  // A plain id is used as it is, so the sweep can look the task up; any other id gets a hashed name
  // (never mistaken for a plain id, so the sweep leaves it to expiry).
  if (/^[A-Za-z0-9_-]{1,120}$/u.test(value) && !value.startsWith("h--")) return value;
  return `h--${createHash("sha256").update(value).digest("hex").slice(0, 40)}`;
}

/**
 * Starts a checkpoint of the working folder without waiting for it. Captures are serialized per task;
 * `awaitGitStepCheckpoints` waits for the queue. Never throws.
 */
export function scheduleGitStepCheckpoint(
  runtime: AgentRuntimeInternal,
  options: { kind: GitStepCheckpointKind; userMessageId: string; toolMessageId?: string },
): void {
  const port = runtime.turnWorktreeTreePort;
  const store = runtime.sessionStore;
  if (!port?.checkpoint || !store?.saveSessionEntry || runtime.config.ephemeral || runtime.config.taskType === "subagent_child") return;
  const lane = lanes.get(runtime) ?? { chain: Promise.resolve(), sequence: 0, running: new Set(), abandonedThrough: 0 };
  lanes.set(runtime, lane);
  const sequence = ++lane.sequence;
  const { sessionId } = runtime;
  const folder = resolve(runtime.workingDirectory);
  const createdAt = Date.now();
  const key = `${createdAt.toString(36)}-${sequence}`;
  const ref = `${GIT_CHECKPOINT_REF_ROOT}/${checkpointRefSegment(String(sessionId))}/${key}`;
  const capture = port.checkpoint.bind(port);
  const save = store.saveSessionEntry.bind(store);
  const workspacePath = runtime.config.workspacePath ?? runtime.workingDirectory;
  const workspaceIdentity = runtime.config.workspaceIdentity ? String(runtime.config.workspaceIdentity) : undefined;
  lane.chain = lane.chain
    .then(async () => {
      if (runtime.sessionId !== sessionId || runtime.sessionStore !== store) return;
      const started = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), GIT_CHECKPOINT_DEADLINE_MS);
      timer.unref?.();
      lane.running.add(controller);
      let result: Awaited<ReturnType<typeof capture>>;
      try {
        // A capture the next tool batch gave up on would see that batch's changes: never start it.
        result = sequence <= lane.abandonedThrough
          ? { ok: false, notGit: false, reason: ABANDONED_REASON }
          : await capture(folder, ref, `Orvlet checkpoint (${options.kind})`, {
              workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
              signal: controller.signal,
              maxNewBytes: GIT_CHECKPOINT_MAX_NEW_BYTES,
            });
      } finally {
        clearTimeout(timer);
        lane.running.delete(controller);
      }
      // An ended capture is never kept, even if it finished: it may hold the next batch's changes. Its
      // ref, if one was written, has no session entry and goes with the sweep.
      if (controller.signal.aborted) {
        result = { ok: false, notGit: false, reason: sequence <= lane.abandonedThrough ? ABANDONED_REASON : TIMED_OUT_REASON };
      }
      const record: GitStepCheckpointRecord = {
        key,
        kind: options.kind,
        userMessageId: options.userMessageId,
        ...(options.toolMessageId ? { toolMessageId: options.toolMessageId } : {}),
        createdAt,
        sequence,
        ...(result.ok
          ? {
              git: {
                root: result.root,
                scope: result.scope,
                commit: result.commit,
                head: result.head,
                ref,
                ...(result.store ? { store: result.store } : {}),
                skippedFiles: result.skippedFiles,
                ...(result.skippedCredentialFiles?.length ? { skippedCredentialFiles: result.skippedCredentialFiles } : {}),
              },
            }
          : { unavailable: result.off ? ("off" as const) : result.notGit ? ("notGit" as const) : ("failed" as const), reason: result.reason }),
        durationMs: Math.round(performance.now() - started),
      };
      if (runtime.sessionId !== sessionId || runtime.sessionStore !== store || runtime.config.ephemeral) return;
      await save({
        id: `git-step-checkpoint:${key}`,
        sessionID: sessionId,
        type: SESSION_ENTRY_GIT_STEP_CHECKPOINT,
        touchSession: false,
        time: { created: createdAt, updated: createdAt },
        data: record,
      });
      runtime.logger?.debug("Git step checkpoint recorded", {
        event: "checkpoint.git_step",
        module: "core.runtime",
        kind: options.kind,
        status: result.ok ? "completed" : "failed",
        unavailable: result.ok ? undefined : record.unavailable,
        durationMs: record.durationMs,
        skippedFileCount: result.ok ? result.skippedFiles.length : 0,
      });
    })
    .catch(() => {
      runtime.logger?.warn("Git step checkpoint failed", {
        event: "checkpoint.git_step",
        module: "core.runtime",
        status: "failed",
      });
    });
}

/**
 * Waits for scheduled checkpoints, at most `GIT_CHECKPOINT_BATCH_WAIT_MS` (then ends the running ones
 * and abandons the queued ones, each recorded as no checkpoint); returns how long the caller waited,
 * in milliseconds. `limitMs` is a test seam.
 */
export async function awaitGitStepCheckpoints(runtime: AgentRuntimeInternal, limitMs = GIT_CHECKPOINT_BATCH_WAIT_MS): Promise<number> {
  const lane = lanes.get(runtime);
  if (!lane) return 0;
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    lane.chain.then(() => true),
    new Promise<boolean>((resolveWait) => {
      timer = setTimeout(() => resolveWait(false), limitMs);
    }),
  ]);
  clearTimeout(timer);
  if (!finished) {
    lane.abandonedThrough = lane.sequence;
    for (const controller of lane.running) controller.abort();
    // An ended Git call stops at once and no further call starts, so this settles quickly; a capture
    // that does not stop is left behind after a short grace and recorded as no checkpoint when it ends.
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([lane.chain, new Promise<void>((resolveGrace) => (grace = setTimeout(resolveGrace, GIT_CHECKPOINT_ABORT_GRACE_MS)))]);
    clearTimeout(grace);
    runtime.logger?.warn("A Git step checkpoint was abandoned so the next step could start", {
      event: "checkpoint.git_step.abandoned",
      module: "core.runtime",
      limitMs,
    });
  }
  const waited = performance.now() - started;
  if (waited >= 1) {
    runtime.logger?.debug("Waited for a Git step checkpoint", {
      event: "checkpoint.git_step.wait",
      module: "core.runtime",
      waitedMs: Math.round(waited),
    });
  }
  return waited;
}

function readRecord(data: unknown): GitStepCheckpointRecord | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Partial<GitStepCheckpointRecord>;
  if (typeof record.key !== "string" || typeof record.userMessageId !== "string") return null;
  if (record.kind !== "turnStart" && record.kind !== "step") return null;
  if (typeof record.createdAt !== "number" || typeof record.sequence !== "number") return null;
  const git = record.git;
  if (git && (typeof git.commit !== "string" || typeof git.root !== "string" || typeof git.scope !== "string")) return null;
  return record as GitStepCheckpointRecord;
}

/** The task's recorded checkpoints, oldest first. */
export async function loadGitStepCheckpoints(
  runtime: AgentRuntimeInternal,
  snapshot?: readonly SessionEntryInfo[],
): Promise<GitStepCheckpointRecord[]> {
  // Reading waits for a running capture (bounded by its own time limit) but never abandons it.
  await lanes.get(runtime)?.chain;
  const entries =
    snapshot ??
    (await runtime.sessionStore?.sessionEntries?.({ sessionID: runtime.sessionId, type: SESSION_ENTRY_GIT_STEP_CHECKPOINT })) ??
    [];
  return entries
    .map((entry) => readRecord(entry.data))
    .filter((record): record is GitStepCheckpointRecord => record !== null)
    .sort((left, right) => left.createdAt - right.createdAt || left.sequence - right.sequence);
}
