/**
 * Temporary chats (specs/temporary-chat.md). A temporary session runs like any other session, using the
 * session store only as runtime working storage, but it is never listed (sessions index, task index,
 * search), never extracts memories or records usage, and is hard-deleted when it is closed, when the
 * agent process shuts down, and — after a crash — on the next start.
 *
 * A marker file per temporary session (`<cli storage>/temporary-sessions/<id>`) is written before the
 * session can reach the store; it is the durable fact that drives the crash sweep and keeps a resumed
 * runtime temporary. Several agent processes can share one store (one per window), so a marker names
 * the process that owns the chat: shutdown purges only its own chats, and a start purges chats whose
 * owning process is gone.
 */
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import { wipeOrvletEngineSessionCaches, type OrvletEngineWipeSummary } from "@orvlet/adapters/model";
import type { Logger, SessionId, SessionStorePort, SessionTreeDeletionResult } from "@orvlet/contracts";
import { getCliStorageRoot } from "../app/paths.js";

const MARKER_DIR = "temporary-sessions";
/**
 * Per-session directories the runtime writes beside the database (tool outputs, artifacts,
 * subagents, and the image/PDF/video copies derived from prompt attachments).
 */
const SESSION_DIRECTORIES = [
  "artifacts",
  "exec",
  "sessions",
  "agents",
  "image-cache",
  "pdf-cache",
  "video-cache",
] as const;
/** Where model input/output records live (development and packaged builds). */
const MODEL_IO_DIRECTORIES = ["debug", "rollout"] as const;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How long a discard waits for the engine wipe (specs/orvlet-engine-cache-and-reasoning.md). */
export const TEMPORARY_SESSION_WIPE_BUDGET_MS = 5_000;
/** The quit sweep runs inside a 400 ms cleanup step; its wipes get a small share of it. */
export const TEMPORARY_SESSION_QUIT_WIPE_BUDGET_MS = 100;

export function resolveTemporarySessionStorageRoot(
  env: NodeJS.ProcessEnv | undefined,
  options: { skipUserConfig?: boolean; skipProjectConfig?: boolean } = {},
): string {
  return getCliStorageRoot(
    resolvePath(
      createConfig({
        env,
        skipUserConfig: options.skipUserConfig,
        skipProjectConfig: options.skipProjectConfig,
      }).config.storage.dir,
    ),
  );
}

function markerDirectory(cliStorageRoot: string): string {
  return join(cliStorageRoot, MARKER_DIR);
}

function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId) || sessionId === "." || sessionId === "..") {
    throw new Error("temporary session id is not a safe path segment");
  }
}

/** Records that a session is temporary before anything about it can be written to the store. */
export async function rememberTemporarySession(cliStorageRoot: string, sessionId: string): Promise<void> {
  assertSafeSessionId(sessionId);
  await mkdir(markerDirectory(cliStorageRoot), { recursive: true, mode: 0o700 });
  await writeFile(join(markerDirectory(cliStorageRoot), sessionId), `${process.pid}\n`, {
    mode: 0o600,
  });
}

export async function isRememberedTemporarySession(
  cliStorageRoot: string,
  sessionId: string,
): Promise<boolean> {
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  return Boolean(await stat(join(markerDirectory(cliStorageRoot), sessionId)).catch(() => null));
}

/** Every remembered temporary session id (any owning process); used to keep them out of listings. */
export async function listRememberedTemporarySessionIds(
  cliStorageRoot: string,
  options: { strict?: boolean } = {},
): Promise<Set<string>> {
  const names = await readdir(markerDirectory(cliStorageRoot)).catch((error: NodeJS.ErrnoException) => {
    if (options.strict && error.code !== "ENOENT") throw error;
    return [] as string[];
  });
  return new Set(names.filter((name) => SAFE_SESSION_ID.test(name)));
}

export interface TemporarySessionPurgeDeps {
  cliStorageRoot: string;
  sessionStore?: Pick<SessionStorePort, "purgeTemporarySession" | "finishSessionFileCleanup">;
  logger?: Pick<Logger, "info" | "warn">;
  /**
   * Asks the built-in Orvlet Engine to drop and zero-overwrite the chat's caches
   * (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"). Defaults to the adapters' wipe of
   * the endpoints this process's requests used; tests inject their own.
   */
  wipeEngineCaches?: (
    sessionIds: readonly string[],
    options?: { timeoutMs?: number },
  ) => Promise<OrvletEngineWipeSummary>;
  /** How long the purge waits for the wipe; default TEMPORARY_SESSION_WIPE_BUDGET_MS. */
  wipeBudgetMs?: number;
}

/**
 * A deleted session's artifact files, except those a surviving fork still links (its copied messages
 * point at `orvlet-artifact://<session>/<id>`; specs/task-history-deletion.md, "Forks"). When the
 * links could not be read, all of them stay.
 */
async function removeArtifactFiles(
  cliStorageRoot: string,
  sessionId: string,
  keep: Pick<SessionTreeDeletionResult, "linkedArtifacts" | "linkedArtifactsUnknown">,
): Promise<void> {
  const directory = join(cliStorageRoot, "artifacts", sessionId);
  if (keep.linkedArtifactsUnknown) return;
  const linked = (keep.linkedArtifacts ?? []).filter((link) => link.sessionId === sessionId).map((link) => link.artifactId);
  if (linked.length === 0) {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  if (!(await cleanupDirectoryExists(directory))) return;
  const names = await readdir(directory);
  for (const name of names) {
    if (linked.some((artifactId) => name.includes(artifactId))) continue;
    await rm(join(directory, name), { recursive: true, force: true });
  }
}

/** Never descend through an intervening link, including a directory replaced between attempts. */
async function cleanupDirectoryExists(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("Session cleanup requires a regular directory.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Removes the files a session keeps beside the database (specs/task-history-deletion.md): its
 * per-session directories, its model input/output records in `debug/` and `rollout/`, and its
 * profile snapshots. Used by a temporary chat's purge and by an ordinary task's deletion.
 */
export async function removeSessionFiles(
  cliStorageRoot: string,
  sessionIds: Iterable<string>,
  keep: Pick<SessionTreeDeletionResult, "linkedArtifacts" | "linkedArtifactsUnknown"> = {},
): Promise<void> {
  for (const directory of [...SESSION_DIRECTORIES, ...MODEL_IO_DIRECTORIES, "session-agent-profiles",
    "session-permission-profiles", "session-recipe-limits", "handoff-checkpoints"]) {
    await cleanupDirectoryExists(join(cliStorageRoot, directory));
  }
  for (const id of sessionIds) {
    if (!SAFE_SESSION_ID.test(id)) continue;
    for (const directory of SESSION_DIRECTORIES) {
      if (directory === "artifacts") await removeArtifactFiles(cliStorageRoot, id, keep);
      else await rm(join(cliStorageRoot, directory, id), { recursive: true, force: true });
    }
    // Model input/output records (trajectory viewer) are one file per session.
    for (const directory of MODEL_IO_DIRECTORIES) {
      await rm(join(cliStorageRoot, directory, `model-io-${id}.jsonl`), { force: true });
    }
    // Main-agent profile snapshot (specs/agent-profiles.md).
    await rm(join(cliStorageRoot, "session-agent-profiles", `${id}.json`), { force: true });
    // Permission profile snapshot (specs/permission-profiles.md).
    await rm(join(cliStorageRoot, "session-permission-profiles", `${id}.json`), { force: true });
    // Recipe limit snapshot (specs/recipes.md).
    await rm(join(cliStorageRoot, "session-recipe-limits", `${id}.json`), { force: true });
    // Handoff checkpoint of a running turn (specs/agent-handoff-checkpoints.md).
    await rm(join(cliStorageRoot, "handoff-checkpoints", `${id}.json`), { force: true });
  }
}

/**
 * Deletes everything a temporary session left: its session tree in the store, the per-session
 * directories of it and its children, then the marker. The marker goes last so a failed purge is
 * retried by the next sweep.
 */
export async function purgeTemporarySession(
  deps: TemporarySessionPurgeDeps,
  sessionId: string,
): Promise<void> {
  assertSafeSessionId(sessionId);
  const store = deps.sessionStore;
  const purged = await store?.purgeTemporarySession?.(
    sessionId as SessionId,
    store.finishSessionFileCleanup ? { storageRoot: deps.cliStorageRoot } : undefined,
  );
  const ids = new Set([sessionId, ...(purged?.sessionIds ?? [])].filter((id) => SAFE_SESSION_ID.test(id)));
  // The engine keeps the chat's KV cache in its own memory (and never on disk for a temporary chat):
  // start dropping it now, concurrently with the file work. One attempt per key, no retry; the purge
  // waits at most its budget, and a failure or abandoned request is only counted.
  const budgetMs = deps.wipeBudgetMs ?? TEMPORARY_SESSION_WIPE_BUDGET_MS;
  const wipeStarted = Date.now();
  const wipePromise = Promise.resolve()
    .then(() => (deps.wipeEngineCaches ?? wipeOrvletEngineSessionCaches)([...ids], { timeoutMs: budgetMs }))
    .catch(() => undefined);
  await removeSessionFiles(deps.cliStorageRoot, ids);
  let budgetTimer: NodeJS.Timeout | undefined;
  const wipe = await Promise.race([
    wipePromise,
    new Promise<undefined>((resolve) => {
      budgetTimer = setTimeout(() => resolve(undefined), Math.max(0, budgetMs - (Date.now() - wipeStarted)));
    }),
  ]);
  if (budgetTimer) clearTimeout(budgetTimer);
  if (purged?.fileCleanupToken) {
    if (!store?.finishSessionFileCleanup) throw new Error("Cannot acknowledge temporary session file cleanup.");
    await store.finishSessionFileCleanup(sessionId as SessionId, purged.fileCleanupToken);
  }
  await rm(join(markerDirectory(deps.cliStorageRoot), sessionId), { force: true });
  deps.logger?.info("Temporary session purged", {
    event: "orvlet_protocol.temporary_session.purged",
    module: "bootstrap.orvlet_protocol",
    sessionCount: ids.size,
    ...(wipe === undefined
      ? { engineWipeAbandoned: true }
      : wipe.requests > 0
        ? {
            engineWipeRequests: wipe.requests,
            engineWipeCompleted: wipe.completed,
            engineWipeFailed: wipe.failed,
          }
        : {}),
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readMarkerOwner(cliStorageRoot: string, sessionId: string): Promise<number | null> {
  const text = await readFile(join(markerDirectory(cliStorageRoot), sessionId), "utf8").catch(() => null);
  const pid = text === null ? Number.NaN : Number.parseInt(text.trim(), 10);
  return Number.isInteger(pid) ? pid : null;
}

/**
 * Purges remembered temporary sessions: `mode: "own"` (shutdown) those of this process, `mode: "orphaned"`
 * (start) those whose owning process no longer runs. Returns the number purged.
 */
export async function sweepTemporarySessions(
  deps: TemporarySessionPurgeDeps,
  mode: "own" | "orphaned",
): Promise<number> {
  const names = await readdir(markerDirectory(deps.cliStorageRoot)).catch(() => [] as string[]);
  let purged = 0;
  // Sweeps run at start and quit: every chat's engine wipe shares one small budget.
  const wipeDeadline = Date.now() + (deps.wipeBudgetMs ?? TEMPORARY_SESSION_QUIT_WIPE_BUDGET_MS);
  for (const name of names) {
    if (!SAFE_SESSION_ID.test(name)) continue;
    const owner = await readMarkerOwner(deps.cliStorageRoot, name);
    const matches = mode === "own" ? owner === process.pid : owner === null || !isProcessAlive(owner);
    if (!matches) continue;
    try {
      await purgeTemporarySession({ ...deps, wipeBudgetMs: Math.max(1, wipeDeadline - Date.now()) }, name);
      purged += 1;
    } catch (error) {
      deps.logger?.warn("Temporary session purge failed", {
        event: "orvlet_protocol.temporary_session.purge_failed",
        module: "bootstrap.orvlet_protocol",
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return purged;
}
