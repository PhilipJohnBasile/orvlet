// Move to runner with the Git state, and Move back to this Mac, on the window's Local Host
// (specs/task-host-move.md, "Desktop"; ledger row 1674). Served on the Host's SSH connections only,
// next to the plain copy of runnerHandoffHost.ts. The Git implementation is the one the CLI's
// `orvlet runner move|move-back` uses (`@orvlet/shared/node/task-host-move`). One record file per
// move lives in `<dataRoot>/runner-moves/`; the runner side is found by its full `remote:ssh:`
// identity on this connection, never by path alone.
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { IRemoteBackend } from "@orvlet/server/remote";
import { buildPosixShellExecCommand, quotePosixPathArg, quotePosixShellArg } from "@orvlet/server/remote/posixShell.js";
import { buildRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import type { RemoteTarget } from "@orvlet/shared/remoteTarget";
import {
  MOVE_BUNDLE_MAX_BYTES,
  destinationBranch,
  moveBackBranch,
  moveRef,
  parseRunnerSnapshot,
  parseRunnerState,
  restoreIntoLocalWorktree,
  runnerSnapshotScript,
  runnerStateScript,
  runnerWorktreeScript,
  selectReturnFiles,
  snapshotLocalCheckout,
  writeMoveWorktreeMetadata,
  type GitSnapshot,
} from "@orvlet/shared/node/task-host-move";
import type {
  RunnerHandoffCopyRequest,
  RunnerHandoffMoveResult,
  RunnerMoveBackRequest,
  RunnerMoveBackResult,
} from "@orvlet/services/runner-handoff/runnerHandoff";

type RunnerBackend = Pick<IRemoteBackend, "exec" | "upload">;
const NO_COMMIT = "This repository has no commit yet.";
const OUTPUT_LIMIT = 64 * 1024;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const MOVE_ID = /^[0-9a-f]{16}$/u;

export interface RunnerMoveHostContext {
  backend: RunnerBackend;
  /** This connection's own target (host, port, user); the runner identity is built from it. */
  target: Extract<RemoteTarget, { kind: "ssh" }>;
  /** This Host's data root (`<dataBaseDir>/.orvlet`): move records and managed worktrees. */
  dataRoot: () => string;
  /** The private staging folder on the runner (absolute), created by the copy path. */
  prepareStaging: () => Promise<string>;
  log?: (message: string) => void;
}

interface RemoteOutput {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs a POSIX sh script on the runner with optional stdin; stdout is kept up to `maxStdout` bytes. */
async function runScript(backend: RunnerBackend, script: string, options: { input?: Buffer; maxStdout?: number } = {}): Promise<RemoteOutput> {
  const stream = await backend.exec(buildPosixShellExecCommand(script));
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  let stderr = "";
  const limit = options.maxStdout ?? OUTPUT_LIMIT;
  const closed = new Promise<number>((resolve) => stream.onClose((code) => resolve(code)));
  stream.stdout.on("data", (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      overflow = true;
      return;
    }
    chunks.push(buffer);
  });
  stream.stderr.on("data", (chunk: Buffer | string) => (stderr = (stderr + chunk.toString()).slice(-OUTPUT_LIMIT)));
  stream.stdin.end(options.input ?? "");
  const code = await closed;
  if (overflow) throw new Error("The runner sent more than a move carries (512 MiB).");
  return { code, stdout: Buffer.concat(chunks), stderr };
}

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";
const detail = (stderr: string) => stderr.trim().split("\n").slice(-3).join(" ").trim();

interface MoveSide {
  sessionId?: string;
  workspaceIdentity: string;
  workspacePath: string;
  branch: string;
  baseCommit: string;
  snapshotCommit: string;
}

/** One desktop move (specs/task-host-move.md, "Move record"). */
export interface DesktopMoveRecord {
  version: 1;
  id: string;
  createdAt: string;
  source: MoveSide & { sessionId: string; repoRoot: string };
  runner: MoveSide;
}

function isSide(value: unknown): value is MoveSide {
  if (typeof value !== "object" || value === null) return false;
  const side = value as Record<string, unknown>;
  return (
    typeof side.workspaceIdentity === "string" && side.workspaceIdentity.length > 0 &&
    typeof side.workspacePath === "string" && isAbsolute(side.workspacePath) &&
    typeof side.branch === "string" && side.branch.length > 0 && side.branch.length <= 255 &&
    typeof side.baseCommit === "string" && SHA.test(side.baseCommit) &&
    typeof side.snapshotCommit === "string" && SHA.test(side.snapshotCommit) &&
    (side.sessionId === undefined || typeof side.sessionId === "string")
  );
}

/** Runtime validation of a record read from disk; anything else is ignored. */
export function parseDesktopMoveRecord(value: unknown): DesktopMoveRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.id !== "string" || !MOVE_ID.test(record.id) || typeof record.createdAt !== "string") return null;
  if (!isSide(record.source) || !isSide(record.runner)) return null;
  const source = record.source as MoveSide & { repoRoot?: unknown };
  if (typeof source.sessionId !== "string" || !source.sessionId || typeof source.repoRoot !== "string" || !isAbsolute(source.repoRoot)) return null;
  return record as unknown as DesktopMoveRecord;
}

export const runnerMovesDir = (dataRoot: string) => join(dataRoot, "runner-moves");

async function readRecords(dataRoot: string): Promise<DesktopMoveRecord[]> {
  const dir = runnerMovesDir(dataRoot);
  const names = await readdir(dir).catch(() => [] as string[]);
  const records: DesktopMoveRecord[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.json$/u.test(name)) continue;
    const parsed = parseDesktopMoveRecord(await readFile(join(dir, name), "utf8").then(JSON.parse).catch(() => null));
    if (parsed && `${parsed.id}.json` === name) records.push(parsed);
  }
  return records;
}

function runnerIdentity(target: RunnerMoveHostContext["target"], path: string): string {
  return buildRemoteWorkspaceIdentity(path, { kind: "ssh", host: target.host, port: target.port ?? 22, username: target.username });
}

/**
 * This Mac → runner. Returns null when the repository has no commit, so the caller copies instead.
 * `localCwd` is the canonical local project of a task the caller already checked.
 */
export async function moveLocalProjectWithGit(
  context: RunnerMoveHostContext,
  request: RunnerHandoffCopyRequest,
  localCwd: string,
): Promise<RunnerHandoffMoveResult | null> {
  const moveId = randomBytes(8).toString("hex");
  let snapshot: GitSnapshot;
  try {
    snapshot = await snapshotLocalCheckout(localCwd, moveId, { includeSecrets: request.includeSecretFiles === true });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(NO_COMMIT)) return null;
    throw error;
  }
  const localTemp = await mkdtemp(join(tmpdir(), "orvlet-runner-move-"));
  let remoteBundle: string | undefined;
  try {
    const bundlePath = join(localTemp, "move.bundle");
    await writeFile(bundlePath, snapshot.bundle, { mode: 0o600 });
    remoteBundle = `${await context.prepareStaging()}/${moveId}.bundle`;
    await context.backend.upload(bundlePath, remoteBundle);
    const root = quotePosixPathArg(request.runnerParentPath.replace(/\/+$/u, "") || "/");
    const branch = destinationBranch(snapshot.branch, moveId);
    const prepared = await runScript(
      context.backend,
      runnerWorktreeScript({
        root,
        repoKey: snapshot.rootCommit.slice(0, 16),
        bundle: quotePosixShellArg(remoteBundle),
        ref: moveRef(moveId),
        worktree: `${root}/${quotePosixShellArg(request.folderName)}`,
        branch,
        baseCommit: snapshot.baseCommit,
        snapshotCommit: snapshot.snapshotCommit,
      }),
    );
    if (prepared.code !== 0) {
      const display = `${request.runnerParentPath.replace(/\/+$/u, "") || "/"}/${request.folderName}`;
      if (prepared.code === 3) throw new Error(`The runner already has ${display}. Remove or rename it there, or choose another folder.`);
      throw new Error(`The runner worktree could not be created${detail(prepared.stderr) ? `: ${detail(prepared.stderr)}` : "."}`);
    }
    // The worktree script removes the bundle itself on success.
    remoteBundle = undefined;
    const remotePath = lastLine(prepared.stdout.toString("utf8"));
    if (!remotePath.startsWith("/")) throw new Error("The runner did not report the new worktree.");
    const identity = runnerIdentity(context.target, remotePath);
    const record: DesktopMoveRecord = {
      version: 1,
      id: moveId,
      createdAt: new Date().toISOString(),
      source: {
        sessionId: request.sourceTaskId,
        workspaceIdentity: request.localWorkspacePath,
        workspacePath: request.localWorkspacePath,
        repoRoot: snapshot.root,
        branch: snapshot.branch ?? "HEAD",
        baseCommit: snapshot.baseCommit,
        snapshotCommit: snapshot.snapshotCommit,
      },
      runner: { workspaceIdentity: identity, workspacePath: remotePath, branch, baseCommit: snapshot.baseCommit, snapshotCommit: snapshot.snapshotCommit },
    };
    const dir = runnerMovesDir(context.dataRoot());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, `${moveId}.json`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    context.log?.(`moved the Git state (${snapshot.selection.files.length} files, ${snapshot.bundle.byteLength} bytes) to a runner worktree; left out ${snapshot.selection.skippedSecrets.length} secret files and ${snapshot.selection.skippedFolders.length} nested repositories`);
    return {
      remotePath,
      copiedFiles: snapshot.selection.files.length,
      archiveBytes: snapshot.bundle.byteLength,
      skippedSecretFiles: snapshot.selection.skippedSecrets,
      skippedNestedRepositories: snapshot.selection.skippedFolders,
      git: { moveId, branch, baseCommit: snapshot.baseCommit, snapshotCommit: snapshot.snapshotCommit, runnerWorkspaceIdentity: identity },
    };
  } finally {
    if (remoteBundle) await runScript(context.backend, `rm -f ${quotePosixShellArg(remoteBundle)}`).catch(() => undefined);
    await rm(localTemp, { recursive: true, force: true });
  }
}

function assertBackRequest(request: RunnerMoveBackRequest): void {
  if (typeof request.runnerWorkspacePath !== "string" || !request.runnerWorkspacePath.startsWith("/")) throw new Error("The runner folder must be an absolute path.");
  if (typeof request.runnerWorkspaceIdentity !== "string" || !request.runnerWorkspaceIdentity.trim()) throw new Error("The runner task has no workspace identity.");
  if (typeof request.runnerTaskId !== "string" || !request.runnerTaskId.trim()) throw new Error("Choose the task to move back.");
}

/** Runner → this Mac: a new managed local worktree with the runner checkout's Git state. */
export async function moveTaskBackWithGit(context: RunnerMoveHostContext, request: RunnerMoveBackRequest): Promise<RunnerMoveBackResult> {
  assertBackRequest(request);
  const identity = runnerIdentity(context.target, request.runnerWorkspacePath);
  if (request.runnerWorkspaceIdentity.trim() !== identity) throw new Error("This runner folder belongs to another connection.");
  const dataRoot = context.dataRoot();
  const record = (await readRecords(dataRoot)).find((entry) => entry.runner.workspaceIdentity.trim() === identity);
  if (!record) throw new Error("This task was not moved to this runner with its Git state; only a task moved with Move to runner… can move back.");
  const dir = runnerMovesDir(dataRoot);
  const returnedPath = join(dir, `${record.id}.returned.json`);
  try {
    // Exclusive: two windows never bring the same task back twice.
    await writeFile(returnedPath, `${JSON.stringify({ version: 1, id: record.id, claimedAt: new Date().toISOString() })}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const earlier = await readFile(returnedPath, "utf8").then((text) => JSON.parse(text) as { worktreePath?: unknown }).catch(() => ({}) as { worktreePath?: unknown });
    throw new Error(`This task already came back${typeof earlier.worktreePath === "string" ? ` in ${earlier.worktreePath}` : ""}.`);
  }
  try {
    const cwd = quotePosixShellArg(request.runnerWorkspacePath);
    const state = await runScript(context.backend, runnerStateScript(cwd));
    if (state.code !== 0) throw new Error(`The runner checkout could not be read${detail(state.stderr) ? `: ${detail(state.stderr)}` : "."}`);
    const runnerState = parseRunnerState(state.stdout.toString("utf8"));
    const returning = selectReturnFiles(runnerState.untracked, request.includeSecretFiles === true);
    const snapshotted = await runScript(context.backend, runnerSnapshotScript(cwd, moveRef(record.id), record.id), {
      input: Buffer.from(returning.files.map((file) => `${file}\0`).join(""), "utf8"),
      maxStdout: Math.ceil(MOVE_BUNDLE_MAX_BYTES * 1.4),
    });
    if (snapshotted.code !== 0) throw new Error(`The runner's Git state could not be read${detail(snapshotted.stderr) ? `: ${detail(snapshotted.stderr)}` : "."}`);
    const snapshot = parseRunnerSnapshot(snapshotted.stdout.toString("utf8"));
    const branch = moveBackBranch(record.source.branch, record.id);
    const managedRoot = join(dataRoot, "worktrees");
    const worktree = await restoreIntoLocalWorktree({
      repoRoot: record.source.repoRoot,
      dataBaseDir: dataRoot,
      managedRoot,
      bundle: snapshot.bundle,
      moveId: record.id,
      baseCommit: runnerState.baseCommit,
      snapshotCommit: snapshot.snapshotCommit,
      branch,
    });
    const movedAt = new Date().toISOString();
    await writeMoveWorktreeMetadata(managedRoot, worktree, {
      repoRoot: record.source.repoRoot,
      baseCommit: runnerState.baseCommit,
      createdAt: movedAt,
      continuedFrom: { sessionId: request.runnerTaskId, title: "Moved back from the runner", workspacePath: request.runnerWorkspacePath, workspaceIdentity: identity },
    });
    await writeFile(
      returnedPath,
      `${JSON.stringify({ version: 1, id: record.id, runnerTaskId: request.runnerTaskId, worktreePath: worktree.worktreePath, branch, baseCommit: runnerState.baseCommit, snapshotCommit: snapshot.snapshotCommit, movedAt }, null, 2)}\n`,
      { mode: 0o600 },
    );
    context.log?.(`moved a runner task back into a managed worktree (${returning.files.length} untracked files; left out ${returning.skippedSecrets.length} secret files and ${returning.skippedFolders.length} nested repositories)`);
    return {
      moveId: record.id,
      worktreePath: worktree.worktreePath,
      branch,
      baseCommit: runnerState.baseCommit,
      sourceTaskId: record.source.sessionId,
      returnedFiles: returning.files.length,
      skippedSecretFiles: returning.skippedSecrets,
      skippedNestedRepositories: returning.skippedFolders,
    };
  } catch (error) {
    // Nothing came back: release the claim so the user can try again.
    await rm(returnedPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
