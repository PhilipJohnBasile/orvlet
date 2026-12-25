// Node store of the team board (specs/agent-teams.md): one append-only JSONL log per project,
// kept in Orvlet's own data folder (not in the project), at
// `<data root>/team/<sha256 of the workspace identity>/board.jsonl`. The workspace identity is
// `workspaceIdentity?.trim() || workspacePath`, so two hosts' projects with the same path never
// share a board. Every event is one line written with a single append (O_APPEND), so concurrent
// agent processes of the same project never interleave lines; the state is the pure fold of the
// file (`team-board.ts`). The store keeps no cache.
import { createHash, randomUUID } from "node:crypto";
import { appendFile, link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  TEAM_BOARD_EVENT_VERSION,
  TEAM_BOARD_LIMITS,
  foldTeamBoardLog,
  type TeamActor,
  type TeamBoardEvent,
  type TeamBoardState,
  type TeamEventOutcome,
} from "./team-board.js";

const TEAM_BOARD_FILE = "board.jsonl";
const TEAM_BOARD_KEY_FILE = "workspace.json";
const TEAM_BOARD_LOCK_FILE = "board.lock";
/** A lock older than this is left over by a writer that died; it is taken over. */
const TEAM_BOARD_LOCK_STALE_MS = 10_000;
const TEAM_BOARD_LOCK_WAIT_MS = 10_000;

/** `{ORVLET_DATA_BASE_DIR or home}/.orvlet`: the data root the desktop passes to its agents. */
export function defaultOrvletDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet");
}

export function teamBoardWorkspaceKey(workspace: { workspaceIdentity?: string; workspacePath: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

/** The folder of one project's board under Orvlet's data root. */
export function teamBoardDir(dataRoot: string, workspace: { workspaceIdentity?: string; workspacePath: string }): string {
  const key = teamBoardWorkspaceKey(workspace);
  return join(dataRoot, "team", createHash("sha256").update(key).digest("hex").slice(0, 32));
}

export function teamBoardPath(boardDir: string): string {
  return join(boardDir, TEAM_BOARD_FILE);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event to commit; `id` may be preset so a later event of the same commit can refer to it. */
export type TeamBoardEventInput = DistributiveOmit<TeamBoardEvent, "v" | "id" | "at" | "actor"> & { id?: string };

export class TeamBoardFullError extends Error {
  readonly reason = "board_full";
  constructor(path: string) {
    super(`The team board log ${path} reached its size limit; archive or remove it to continue.`);
  }
}

export async function readTeamBoard(boardDir: string): Promise<TeamBoardState> {
  let text = "";
  try {
    text = await readFile(teamBoardPath(boardDir), "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  return foldTeamBoardLog(text);
}

export class TeamBoardBusyError extends Error {
  readonly reason = "board_busy";
  constructor(path: string) {
    super(`The team board ${path} stayed locked by another writer; try again.`);
  }
}

/**
 * Cross-process append lock (an exclusive lock file next to the log, holding its owner's random
 * token): the size check, the torn-line repair and the append happen under it, so the size limit
 * holds and large commits of several processes never interleave. Readers never take it.
 *
 * A lock left by a writer that died is taken over atomically: the taker renames it to a unique
 * name (only one taker's rename can succeed) and checks that the file it moved carries the token it
 * judged stale; a fresh lock moved by mistake is linked back. Only the owner removes its lock, the
 * same way (rename aside, check the token, link back if it is someone else's). The holder checks it
 * still owns the lock right before it appends.
 */
/** Thrown by the work when its lock was taken over before it appended; the lock is taken again. */
class TeamBoardLockLostError extends Error {}

async function withAppendLock<T>(boardDir: string, work: (stillOwner: () => Promise<boolean>) => Promise<T>): Promise<T> {
  const started = Date.now();
  for (;;) {
    try {
      return await withAppendLockOnce(boardDir, started, work);
    } catch (cause) {
      // Racing takers of a stale lock can move each other's fresh lock aside; the one that lost it
      // wrote nothing, so it tries again until the wait time is used up.
      if (!(cause instanceof TeamBoardLockLostError)) throw cause;
      if (Date.now() - started > TEAM_BOARD_LOCK_WAIT_MS) throw new TeamBoardBusyError(boardDir);
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 15)));
    }
  }
}

async function withAppendLockOnce<T>(
  boardDir: string,
  started: number,
  work: (stillOwner: () => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const lockPath = join(boardDir, TEAM_BOARD_LOCK_FILE);
  const token = randomUUID();
  const readToken = (path: string) => readFile(path, "utf8").catch(() => null);
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(token);
      } finally {
        await handle.close();
      }
      break;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      const staleToken = await readToken(lockPath);
      const info = await stat(lockPath).catch(() => null);
      if (staleToken !== null && info && Date.now() - info.mtimeMs > TEAM_BOARD_LOCK_STALE_MS) {
        await takeOverStaleLock(lockPath, staleToken);
        continue;
      }
      if (Date.now() - started > TEAM_BOARD_LOCK_WAIT_MS) throw new TeamBoardBusyError(boardDir);
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 15)));
    }
  }
  try {
    return await work(async () => (await readToken(lockPath)) === token);
  } finally {
    await releaseLock(lockPath, token);
  }
}

/** Moves the lock aside under a unique name; returns that name, or null when it was already gone. */
async function moveAside(lockPath: string): Promise<string | null> {
  const aside = `${lockPath}.${randomUUID()}`;
  try {
    await rename(lockPath, aside);
    return aside;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/** Puts a lock moved aside by mistake back, unless the name is taken again; then drops the copy. */
async function restore(aside: string, lockPath: string): Promise<void> {
  await link(aside, lockPath).catch(() => undefined);
  await rm(aside, { force: true });
}

async function takeOverStaleLock(lockPath: string, staleToken: string): Promise<void> {
  const aside = await moveAside(lockPath);
  if (!aside) return;
  const moved = await readFile(aside, "utf8").catch(() => null);
  if (moved === staleToken) {
    await rm(aside, { force: true });
    return;
  }
  // Another writer took the lock between our check and our rename: give it back.
  await restore(aside, lockPath);
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const aside = await moveAside(lockPath);
  if (!aside) return;
  const moved = await readFile(aside, "utf8").catch(() => null);
  if (moved === token) {
    await rm(aside, { force: true });
    return;
  }
  // Not ours (our lock was taken over as stale): leave the other owner's lock in place.
  await restore(aside, lockPath);
}

/** True when the log is missing, empty or ends with a newline (no torn last line). */
async function endsWithNewline(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null;
    throw cause;
  });
  if (!handle) return true;
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const byte = Buffer.alloc(1);
    await handle.read(byte, 0, 1, size - 1);
    return byte[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/**
 * Appends events and folds the log again. Each event's outcome is the fold's, so a change that
 * lost a race (a stale revision) is reported as rejected even though its line is in the log.
 * `workspaceKey` is recorded next to the log once, so the folder can be traced to its project.
 */
export async function commitTeamBoardEvents(
  boardDir: string,
  actor: TeamActor,
  inputs: readonly TeamBoardEventInput[],
  now: () => number = Date.now,
  workspaceKey?: string,
): Promise<{ state: TeamBoardState; events: TeamBoardEvent[]; outcomes: TeamEventOutcome[] }> {
  const path = teamBoardPath(boardDir);
  await mkdir(boardDir, { recursive: true, mode: 0o700 });
  if (workspaceKey) {
    await writeFile(join(boardDir, TEAM_BOARD_KEY_FILE), JSON.stringify({ workspace: workspaceKey }), { flag: "wx" }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "EEXIST") throw cause;
      },
    );
  }
  const events = inputs.map(
    (input) =>
      ({ ...input, v: TEAM_BOARD_EVENT_VERSION, id: input.id ?? `tev_${randomUUID()}`, at: now(), actor }) as TeamBoardEvent,
  );
  if (events.length > 0) {
    const text = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    await withAppendLock(boardDir, async (stillOwner) => {
      const size = (await stat(path).catch(() => null))?.size ?? 0;
      if (size + Buffer.byteLength(text) > TEAM_BOARD_LIMITS.logBytes) throw new TeamBoardFullError(path);
      // A writer that died mid-line left a torn tail: start on a new line so this commit survives.
      const prefix = (await endsWithNewline(path)) ? "" : "\n";
      if (!(await stillOwner())) throw new TeamBoardLockLostError();
      // One write for all lines of this commit: they stay together and in order.
      await appendFile(path, prefix + text, { flag: "a", mode: 0o600 });
    });
  }
  const state = await readTeamBoard(boardDir);
  const outcomes = events.map(
    (event) => state.outcomes.get(event.id) ?? ({ applied: false, reason: "invalid" } as TeamEventOutcome),
  );
  return { state, events, outcomes };
}
