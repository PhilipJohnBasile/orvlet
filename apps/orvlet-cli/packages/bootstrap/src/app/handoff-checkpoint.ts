// Periodic handoff checkpoints of a running agent session (specs/agent-handoff-checkpoints.md).
// While a turn runs, the app writes the session's transcript, model choice and a few workspace facts
// to one local file every N seconds (and at the start and end of the turn), so the run can be
// resumed after a crash, or on another machine the user copies the file to. Local files only: no
// network, no upload. The file is a copy; the session store stays the single owner of the session.
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { SessionEvent, SessionEventSink, SessionId, SessionStorePort } from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { readSessionModelSelection } from "./session-store.js";

export const HANDOFF_CHECKPOINT_VERSION = 1;
export const HANDOFF_CHECKPOINT_KIND = "orvlet.handoff-checkpoint";
export const HANDOFF_CHECKPOINT_INTERVAL_ENV = "ORVLET_HANDOFF_CHECKPOINT_INTERVAL_SECONDS";
export const HANDOFF_CHECKPOINT_DEFAULT_SECONDS = 60;
export const HANDOFF_CHECKPOINT_MIN_SECONDS = 1;
export const HANDOFF_CHECKPOINT_MAX_SECONDS = 3_600;
/** A checkpoint of a session that has not been touched for this long is removed at startup. */
export const HANDOFF_CHECKPOINT_RETENTION_DAYS = 30;
const MAX_UNCOMMITTED_PATHS = 200;
/** Largest `git diff HEAD` a checkpoint carries; a bigger one is left out and flagged. */
export const HANDOFF_CHECKPOINT_MAX_PATCH_BYTES = 1024 * 1024;

export type HandoffCheckpointReason = "turn_started" | "periodic" | "turn_ended" | "session_ended";

/**
 * The interval setting. `0` turns checkpoints off. An explicit option wins over the environment;
 * an unreadable or out-of-range value falls back to the default instead of silently disabling.
 */
export function resolveHandoffCheckpointIntervalSeconds(env: NodeJS.ProcessEnv | undefined, override?: number): number {
  const raw = override ?? (env?.[HANDOFF_CHECKPOINT_INTERVAL_ENV] === undefined ? undefined : Number(env[HANDOFF_CHECKPOINT_INTERVAL_ENV]));
  if (raw === undefined || !Number.isFinite(raw)) return HANDOFF_CHECKPOINT_DEFAULT_SECONDS;
  if (raw === 0) return 0;
  return Math.min(HANDOFF_CHECKPOINT_MAX_SECONDS, Math.max(HANDOFF_CHECKPOINT_MIN_SECONDS, Math.round(raw)));
}

const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,200}$/u;
const isoDate = z.string().refine((value) => Number.isFinite(Date.parse(value)), { message: "must be a date" });

/** The transcript part has the same shape as `_orvlet/session/export` (specs/sdk-session-storage.md). */
const snapshotSchema = z
  .object({
    version: z.literal(1),
    sessionId: z.string().regex(SESSION_ID),
    cwd: z.string().min(1).max(4096),
    title: z.string().max(1_000),
    createdAt: isoDate,
    updatedAt: isoDate,
    messages: z.array(z.object({ info: z.object({ id: z.string() }).passthrough(), parts: z.array(z.unknown()) })),
    modelSelection: z.object({ providerId: z.string().min(1), modelId: z.string().min(1) }).passthrough().optional(),
  })
  .strict();

export const handoffCheckpointSchema = z
  .object({
    kind: z.literal(HANDOFF_CHECKPOINT_KIND),
    version: z.literal(HANDOFF_CHECKPOINT_VERSION),
    /** Counts writes of this session's file in this agent process; a later process starts at 1 again. */
    sequence: z.number().int().min(1),
    savedAt: isoDate,
    reason: z.enum(["turn_started", "periodic", "turn_ended", "session_ended"]),
    /** A turn was running when this was written; the run is resumable, not finished. */
    turnInFlight: z.boolean(),
    workspace: z
      .object({
        cwd: z.string().min(1),
        gitHead: z.string().max(80).optional(),
        /** Paths git reports as changed. Their contents are not in the checkpoint. */
        uncommittedPaths: z.array(z.string().max(1_024)).max(MAX_UNCOMMITTED_PATHS).optional(),
        uncommittedPathsTruncated: z.boolean().optional(),
        /** `git diff HEAD` of the tracked files (no untracked files), when it fits; covered by `patchSHA256`. */
        patch: z.string().max(HANDOFF_CHECKPOINT_MAX_PATCH_BYTES).optional(),
        patchSHA256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
        patchTruncated: z.boolean().optional(),
      })
      .strict(),
    snapshot: snapshotSchema,
    /** SHA-256 over the canonical JSON of `snapshot`; a copied or edited file that no longer matches is refused. */
    snapshotSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();

export type HandoffCheckpoint = z.infer<typeof handoffCheckpointSchema>;
export type HandoffSnapshot = z.infer<typeof snapshotSchema>;

/** JSON with object keys sorted at every level, so the digest does not depend on key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function snapshotDigest(snapshot: unknown): string {
  return createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
}

export function handoffCheckpointDirectory(cliStorageRoot: string): string {
  return join(cliStorageRoot, "handoff-checkpoints");
}

export function handoffCheckpointFile(directory: string, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error("Not a session id.");
  return join(directory, `${sessionId}.json`);
}

/** Parses and verifies a checkpoint read from disk or received from another machine. */
export function parseHandoffCheckpoint(value: unknown): HandoffCheckpoint {
  const parsed = handoffCheckpointSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`The handoff checkpoint is invalid${issue ? ` (${issue.path.map(String).join(".") || "root"})` : ""}.`);
  }
  // The digest is checked over what was read, not over the schema's re-ordered copy.
  if (snapshotDigest((value as { snapshot: unknown }).snapshot) !== parsed.data.snapshotSHA256)
    throw new Error("The handoff checkpoint does not match its checksum; it was changed or damaged.");
  const { patch, patchSHA256 } = parsed.data.workspace;
  if ((patch === undefined) !== (patchSHA256 === undefined) || (patch !== undefined && createHash("sha256").update(patch).digest("hex") !== patchSHA256))
    throw new Error("The handoff checkpoint's workspace changes do not match their checksum; it was changed or damaged.");
  const sessionId = parsed.data.snapshot.sessionId;
  for (const message of parsed.data.snapshot.messages) {
    const info = message.info as { sessionID?: unknown };
    if (info.sessionID !== sessionId) throw new Error("A message in the handoff checkpoint does not belong to its session.");
  }
  return parsed.data;
}

export async function readHandoffCheckpoint(path: string): Promise<HandoffCheckpoint> {
  return parseHandoffCheckpoint(JSON.parse(await readFile(path, "utf8")) as unknown);
}

/** Written to a private temporary file and renamed, so a crash leaves the previous complete file. */
export async function writeHandoffCheckpoint(directory: string, checkpoint: HandoffCheckpoint): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700).catch(() => undefined);
  const path = handoffCheckpointFile(directory, checkpoint.snapshot.sessionId);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(checkpoint)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return path;
}

export interface HandoffCheckpointSummary {
  sessionId: string;
  title: string;
  cwd: string;
  savedAt: string;
  sequence: number;
  turnInFlight: boolean;
  messageCount: number;
  file: string;
}

/** The checkpoints of a folder, newest first. Unreadable or tampered files are skipped. */
export async function listHandoffCheckpoints(directory: string, cwd?: string): Promise<HandoffCheckpointSummary[]> {
  const summaries: HandoffCheckpointSummary[] = [];
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = join(directory, name);
    try {
      const checkpoint = await readHandoffCheckpoint(file);
      if (cwd !== undefined && checkpoint.workspace.cwd !== cwd) continue;
      summaries.push({
        sessionId: checkpoint.snapshot.sessionId,
        title: checkpoint.snapshot.title,
        cwd: checkpoint.workspace.cwd,
        savedAt: checkpoint.savedAt,
        sequence: checkpoint.sequence,
        turnInFlight: checkpoint.turnInFlight,
        messageCount: checkpoint.snapshot.messages.length,
        file,
      });
    } catch {
      // Not a valid checkpoint; leave it alone.
    }
  }
  return summaries.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
}

/** Removes checkpoint files not modified within the retention window. Returns how many were removed. */
export async function pruneHandoffCheckpoints(directory: string, nowMs: number, retentionDays = HANDOFF_CHECKPOINT_RETENTION_DAYS): Promise<number> {
  let removed = 0;
  const cutoff = nowMs - retentionDays * 86_400_000;
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = join(directory, name);
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() && info.mtimeMs < cutoff) {
      await rm(file, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/** Git facts about the folder; each part is omitted when git is missing, slow or the folder is not a repository. */
export async function readWorkspaceFacts(cwd: string): Promise<HandoffCheckpoint["workspace"]> {
  const run = async (args: string[]) => {
    const result = await runHardenedGit(cwd, args, { trust: "read", timeoutMs: 4_000, maxOutputBytes: 2 * HANDOFF_CHECKPOINT_MAX_PATCH_BYTES });
    if (result.exitCode !== 0 || result.abnormal) throw new Error("git did not answer");
    return result.stdout;
  };
  const facts: HandoffCheckpoint["workspace"] = { cwd };
  try {
    const head = (await run(["rev-parse", "HEAD"])).trim();
    if (/^[0-9a-f]{7,64}$/u.test(head)) facts.gitHead = head;
    const entries = (await run(["status", "--porcelain=v1", "-z"])).split("\0").filter(Boolean);
    const paths = entries.map((entry) => entry.slice(3)).filter(Boolean);
    facts.uncommittedPaths = paths.slice(0, MAX_UNCOMMITTED_PATHS);
    if (paths.length > MAX_UNCOMMITTED_PATHS) facts.uncommittedPathsTruncated = true;
    if (paths.length > 0) {
      const diff = await run(["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color"]).catch(() => undefined);
      if (diff === undefined || Buffer.byteLength(diff) > HANDOFF_CHECKPOINT_MAX_PATCH_BYTES) facts.patchTruncated = true;
      else if (diff.length > 0) {
        facts.patch = diff;
        facts.patchSHA256 = createHash("sha256").update(diff).digest("hex");
      }
    }
  } catch {
    // Not a git folder, or git is unavailable.
  }
  return facts;
}

/** The session's stored transcript as a snapshot (the shape of `_orvlet/session/export`). */
export async function captureSessionSnapshot(
  store: Pick<SessionStorePort, "getSession" | "messages" | "sessionEntries">,
  sessionId: string,
  cwd: string,
): Promise<HandoffSnapshot | undefined> {
  const info = await store.getSession(sessionId as SessionId);
  if (!info) return undefined;
  const messages = await store.messages({ sessionID: info.id });
  const modelSelection = await readSessionModelSelection(store, info.id).catch(() => undefined);
  return {
    version: 1,
    sessionId: String(info.id),
    cwd,
    title: info.title,
    createdAt: new Date(info.time.created).toISOString(),
    updatedAt: new Date(info.time.updated).toISOString(),
    messages: messages as unknown as HandoffSnapshot["messages"],
    ...(modelSelection ? { modelSelection } : {}),
  };
}

export interface HandoffCheckpointerOptions {
  sessionId: string;
  cwd: string;
  directory: string;
  intervalSeconds: number;
  runtime: { subscribeEvents(sink: SessionEventSink): () => void };
  capture: () => Promise<HandoffSnapshot | undefined>;
  workspaceFacts?: (cwd: string) => Promise<HandoffCheckpoint["workspace"]>;
  now?: () => number;
  warn?: (message: string, context?: Record<string, unknown>) => void;
  /** Injected in tests. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface HandoffCheckpointer {
  /** Stops the timer and the event subscription and waits for a write in progress. */
  stop(): Promise<void>;
  /** Writes now and waits for it (tests and shutdown). */
  flush(reason: HandoffCheckpointReason): Promise<void>;
}

const noopCheckpointer: HandoffCheckpointer = { stop: async () => undefined, flush: async () => undefined };

/**
 * Subscribes to the runtime's session events. While a turn runs, a checkpoint is written every
 * `intervalSeconds`, and one at the turn's start and end. A write that fails is logged and never
 * affects the turn. An unchanged transcript is not rewritten.
 */
export function startHandoffCheckpointer(options: HandoffCheckpointerOptions): HandoffCheckpointer {
  if (options.intervalSeconds <= 0) return noopCheckpointer;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => {
    const handle = setInterval(callback, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
  let timer: unknown;
  let turnInFlight = false;
  let sequence = 0;
  let lastWritten = "";
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;
  let stopped = false;

  const write = async (reason: HandoffCheckpointReason): Promise<void> => {
    try {
      const snapshot = await options.capture();
      if (!snapshot) return;
      const digest = snapshotDigest(snapshot);
      const signature = `${digest}:${turnInFlight}`;
      if (signature === lastWritten) return;
      const workspace = await (options.workspaceFacts ?? readWorkspaceFacts)(options.cwd);
      const checkpoint: HandoffCheckpoint = {
        kind: HANDOFF_CHECKPOINT_KIND,
        version: HANDOFF_CHECKPOINT_VERSION,
        sequence: sequence + 1,
        savedAt: new Date(now()).toISOString(),
        reason,
        turnInFlight,
        workspace,
        snapshot,
        snapshotSHA256: digest,
      };
      await writeHandoffCheckpoint(options.directory, checkpoint);
      sequence += 1;
      lastWritten = signature;
    } catch (error) {
      options.warn?.("could not save a handoff checkpoint", { reason, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const schedule = (reason: HandoffCheckpointReason, coalesce: boolean): Promise<void> => {
    // A periodic tick is skipped while a write is still queued; the next tick or the turn end covers it.
    if (coalesce && pending > 0) return chain;
    pending += 1;
    chain = chain.then(() => write(reason)).finally(() => {
      pending -= 1;
    });
    return chain;
  };

  const clear = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  const unsubscribe = options.runtime.subscribeEvents({
    onSessionEvent(event: SessionEvent) {
      if (stopped) return;
      switch (event.type) {
        case SessionEventType.TurnStarted:
          turnInFlight = true;
          clear();
          timer = setTimer(() => void schedule("periodic", true), options.intervalSeconds * 1_000);
          void schedule("turn_started", false);
          break;
        case SessionEventType.TurnComplete:
        case SessionEventType.TurnError:
          turnInFlight = false;
          clear();
          void schedule("turn_ended", false);
          break;
        case SessionEventType.SessionEnded:
          turnInFlight = false;
          clear();
          void schedule("session_ended", false);
          break;
        default:
      }
    },
  });

  return {
    flush: (reason) => schedule(reason, false),
    async stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clear();
      await chain;
    },
  };
}

/**
 * The app's checkpointer (specs/agent-handoff-checkpoints.md): root tasks only, interval from the
 * app option or `ORVLET_HANDOFF_CHECKPOINT_INTERVAL_SECONDS`, files under the CLI storage root.
 */
export function startAppHandoffCheckpointer(input: {
  options: { env?: NodeJS.ProcessEnv | undefined; handoffCheckpointIntervalSeconds?: number | undefined };
  runtimeConfig: { taskType?: string | undefined };
  cliStorageRoot: string;
  sessionId: string | { toString(): string };
  workingDirectory: string;
  runtime: { subscribeEvents(sink: SessionEventSink): () => void };
  sessionStore: Pick<SessionStorePort, "getSession" | "messages" | "sessionEntries">;
  logger: { warn(message: string, context?: Record<string, unknown>): void };
}): HandoffCheckpointer | undefined {
  const taskType = input.runtimeConfig.taskType;
  if (taskType === "subagent_child" || taskType === "workflow_child" || taskType === "nested_workflow_child") return undefined;
  const intervalSeconds = resolveHandoffCheckpointIntervalSeconds(input.options.env ?? process.env, input.options.handoffCheckpointIntervalSeconds);
  if (intervalSeconds <= 0) return undefined;
  const directory = handoffCheckpointDirectory(input.cliStorageRoot);
  const sessionId = String(input.sessionId);
  void pruneHandoffCheckpoints(directory, Date.now()).catch(() => undefined);
  return startHandoffCheckpointer({
    sessionId,
    cwd: input.workingDirectory,
    directory,
    intervalSeconds,
    runtime: input.runtime,
    capture: () => captureSessionSnapshot(input.sessionStore, sessionId, input.workingDirectory),
    warn: (message, context) => input.logger.warn(message, context),
  });
}
