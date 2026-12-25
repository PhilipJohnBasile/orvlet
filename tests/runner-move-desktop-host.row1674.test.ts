// Run with: pnpm exec tsx --test tests/runner-move-desktop-host.row1674.test.ts
// Ledger row 1674, specs/task-host-move.md "Desktop": the window Host's Move to runner with the Git
// state and its Move back to this Mac. The backend runs its commands in /bin/sh on this Mac with a
// scratch HOME as the runner's home (no SSH server; the Electron fixture
// tests/fixtures/task-host-move-desktop.row1674.mjs uses a loopback sshd). The move makes a runner
// worktree on the base commit with its own branch and the uncommitted changes (no `.env`), writes
// the record with this connection's identity, a repository without a commit falls back to the copy,
// the move back restores a managed local worktree with the runner's changes and metadata, and
// another identity, an unrecorded folder and a second move back are refused. The user's checkout,
// index and refs never change.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildRemoteWorkspaceIdentity } from "../packages/shared/src/index.ts";
import { createRunnerHandoffHostService } from "../packages/desktop/src/host/runnerHandoffHost.ts";
import { runnerShellBackend } from "./support/runnerShellBackend.ts";

const exec = promisify(execFile);
const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];
const TASK = "task1234-abcd";
const TARGET = { kind: "ssh" as const, host: "runner.example", port: 2222, username: "dev" };
const git = async (cwd: string, ...args: string[]) => (await exec("git", [...GIT_IDENTITY, ...args], { cwd })).stdout;

async function fixture(t: { after(callback: () => Promise<void>): void }, options: { commit?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-move-desktop-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "runner-home");
  const project = join(root, "project");
  const dataRoot = join(root, "data", ".orvlet");
  await mkdir(home);
  await mkdir(join(project, "src"), { recursive: true });
  await git(project, "init", "-q", "-b", "main");
  await writeFile(join(project, "src", "app.ts"), "export const answer = 1;\n");
  await writeFile(join(project, ".gitignore"), "*.log\n");
  if (options.commit !== false) {
    await git(project, "add", "-A");
    await git(project, "commit", "-q", "-m", "initial");
    await git(project, "checkout", "-q", "-b", "feature");
  }
  await writeFile(join(project, "src", "app.ts"), "export const answer = 42; // uncommitted\n");
  await writeFile(join(project, "staged.txt"), "staged\n");
  await git(project, "add", "staged.txt");
  await writeFile(join(project, "notes.md"), "untracked notes\n");
  await writeFile(join(project, ".env"), "API_TOKEN=do-not-copy\n");
  await writeFile(join(project, "debug.log"), "ignored\n");
  const service = (backend: ReturnType<typeof runnerShellBackend>["backend"]) =>
    createRunnerHandoffHostService(backend, {
      isLocalTask: async ({ workspacePath, taskId }) => taskId === TASK && workspacePath === project,
      moves: { target: TARGET, dataRoot: () => dataRoot },
    });
  return { root, home, project, dataRoot, service };
}

const request = (project: string) => ({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/orvlet-runner", folderName: "project-task1234" });

test("Move to runner carries the branch, base commit and uncommitted changes into a runner worktree and records both identities", async (t) => {
  const { home, project, dataRoot, service } = await fixture(t);
  const { backend } = runnerShellBackend(home);
  const base = (await git(project, "rev-parse", "HEAD")).trim();
  const statusBefore = await git(project, "status", "--porcelain");
  const indexBefore = await git(project, "diff", "--cached", "--name-only");

  const result = await service(backend).moveLocalProject(request(project));
  const runnerFolder = join(home, "orvlet-runner", "project-task1234");
  assert.equal(result.remotePath, runnerFolder);
  assert.ok(result.git, "a repository with a commit moves with its Git state");
  assert.equal(result.git.baseCommit, base);
  assert.match(result.git.branch, /^feature-[0-9a-f]{8}$/u);
  assert.equal(result.git.runnerWorkspaceIdentity, buildRemoteWorkspaceIdentity(runnerFolder, TARGET));
  assert.deepEqual(result.skippedSecretFiles, [".env"]);

  // The runner worktree: same base, its own branch, the changes (staged arrives unstaged); no .env, no ignored file.
  assert.equal((await git(runnerFolder, "rev-parse", "HEAD")).trim(), base);
  assert.equal((await git(runnerFolder, "branch", "--show-current")).trim(), result.git.branch);
  const runnerStatus = await git(runnerFolder, "status", "--porcelain");
  assert.match(runnerStatus, /^ M src\/app\.ts$/mu);
  assert.match(runnerStatus, /^\?\? notes\.md$/mu);
  assert.match(runnerStatus, /^\?\? staged\.txt$/mu);
  assert.equal(existsSync(join(runnerFolder, ".env")), false);
  assert.equal(existsSync(join(runnerFolder, "debug.log")), false);
  assert.ok(existsSync(join(home, "orvlet-runner", ".orvlet-repos")), "a bare repository per source repository");
  assert.deepEqual(await readdir(join(home, ".orvlet", "tmp", "runner-handoff")), [], "the staged bundle is removed");

  // The record names both sides by identity.
  const record = JSON.parse(await readFile(join(dataRoot, "runner-moves", `${result.git.moveId}.json`), "utf8"));
  assert.equal(record.source.sessionId, TASK);
  assert.equal(record.source.workspaceIdentity, project);
  assert.equal(record.source.branch, "feature");
  assert.equal(record.runner.workspaceIdentity, result.git.runnerWorkspaceIdentity);
  assert.equal(record.runner.workspacePath, runnerFolder);

  // The user's checkout, index and refs are unchanged.
  assert.equal(await git(project, "status", "--porcelain"), statusBefore);
  assert.equal(await git(project, "diff", "--cached", "--name-only"), indexBefore);
  assert.equal((await git(project, "for-each-ref", "refs/orvlet")).trim(), "");

  // An existing folder is refused untouched.
  await assert.rejects(service(backend).moveLocalProject(request(project)), /The runner already has ~\/orvlet-runner\/project-task1234/u);
  assert.equal((await readdir(join(dataRoot, "runner-moves"))).length, 1, "a refused move writes no record");
  // Another task or project is never read.
  await assert.rejects(service(backend).moveLocalProject({ ...request(project), sourceTaskId: "other" }), /Only the project of a local task/u);
});

test("a repository without a commit falls back to the copy", async (t) => {
  const { home, project, dataRoot, service } = await fixture(t, { commit: false });
  const { backend } = runnerShellBackend(home);
  const result = await service(backend).moveLocalProject(request(project));
  assert.equal(result.git, undefined);
  assert.equal(existsSync(join(result.remotePath, ".git")), false, "a plain copy");
  assert.equal(await readFile(join(result.remotePath, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted\n");
  assert.equal(existsSync(join(dataRoot, "runner-moves")), false, "no move record for a copy");
});

test("Move back restores the runner's Git state into a managed local worktree; other identities, unrecorded folders and a second move back are refused", async (t) => {
  const { home, project, dataRoot, service } = await fixture(t);
  const { backend } = runnerShellBackend(home);
  const moved = await service(backend).moveLocalProject(request(project));
  const runnerFolder = moved.remotePath;
  // The runner's agent changes a file and adds two.
  await appendFile(join(runnerFolder, "src", "app.ts"), "export const runner = true;\n");
  await writeFile(join(runnerFolder, "runner-new.txt"), "from the runner\n");
  await writeFile(join(runnerFolder, ".env.runner"), "SECRET=stays\n");
  const statusBefore = await git(project, "status", "--porcelain");
  const back = { runnerWorkspacePath: runnerFolder, runnerWorkspaceIdentity: moved.git!.runnerWorkspaceIdentity, runnerTaskId: "runner-task-1" };

  await assert.rejects(
    service(backend).moveTaskBack({ ...back, runnerWorkspaceIdentity: buildRemoteWorkspaceIdentity(runnerFolder, { ...TARGET, host: "other.example" }) }),
    /belongs to another connection/u,
  );
  await assert.rejects(
    service(backend).moveTaskBack({ ...back, runnerWorkspacePath: join(home, "elsewhere"), runnerWorkspaceIdentity: buildRemoteWorkspaceIdentity(join(home, "elsewhere"), TARGET) }),
    /was not moved to this runner with its Git state/u,
  );

  const result = await service(backend).moveTaskBack(back);
  assert.equal(result.sourceTaskId, TASK);
  assert.equal(result.branch, `feature-back-${moved.git!.moveId.slice(0, 8)}`);
  assert.equal(result.worktreePath, join(await realpath(join(dataRoot, "worktrees")), result.worktreePath.split("/").at(-2)!, `move-${moved.git!.moveId.slice(0, 12)}`));
  assert.deepEqual(result.skippedSecretFiles, [".env.runner"]);
  assert.equal(await readFile(join(result.worktreePath, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted\nexport const runner = true;\n");
  assert.equal(await readFile(join(result.worktreePath, "runner-new.txt"), "utf8"), "from the runner\n");
  assert.equal(await readFile(join(result.worktreePath, "notes.md"), "utf8"), "untracked notes\n");
  assert.equal(existsSync(join(result.worktreePath, ".env.runner")), false, "a runner file that may contain secrets stays there");
  assert.equal((await git(result.worktreePath, "branch", "--show-current")).trim(), result.branch);
  assert.equal((await git(result.worktreePath, "rev-parse", "HEAD")).trim(), moved.git!.baseCommit);

  const metaDir = join(result.worktreePath, "..", ".meta");
  const meta = JSON.parse(await readFile(join(metaDir, (await readdir(metaDir))[0]!), "utf8"));
  assert.deepEqual(meta.continuedFrom, { sessionId: "runner-task-1", title: "Moved back from the runner", workspacePath: runnerFolder, workspaceIdentity: back.runnerWorkspaceIdentity });
  assert.equal(meta.createdBy, "user");
  assert.equal(meta.carriedChanges, true);
  assert.equal(meta.parentRepoRoot, project);

  // The user's checkout and branch are unchanged; the runner worktree is left as it is.
  assert.equal(await git(project, "status", "--porcelain"), statusBefore);
  assert.equal((await git(project, "branch", "--show-current")).trim(), "feature");
  assert.equal((await git(project, "for-each-ref", "refs/orvlet")).trim(), "");
  assert.ok(existsSync(join(runnerFolder, "runner-new.txt")));

  await assert.rejects(service(backend).moveTaskBack(back), new RegExp(`already came back in ${result.worktreePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
});

test("a web remote client's service only refuses, and a Host without move context refuses a move back", async () => {
  const { runnerHandoffChannelOverride } = await import("../packages/desktop/src/host/runnerHandoffHost.ts");
  const override = runnerHandoffChannelOverride("web-remote-replayable")!;
  await assert.rejects(override.moveLocalProject({ localWorkspacePath: "/x", sourceTaskId: TASK, runnerParentPath: "~", folderName: "a" }), /desktop app only/u);
  await assert.rejects(override.moveTaskBack({ runnerWorkspacePath: "/x", runnerWorkspaceIdentity: "remote:ssh:h:22:u:/x", runnerTaskId: "t" }), /desktop app only/u);
  const { backend } = runnerShellBackend(tmpdir());
  const plain = createRunnerHandoffHostService(backend, { isLocalTask: async () => false });
  await assert.rejects(plain.moveTaskBack({ runnerWorkspacePath: "/x", runnerWorkspaceIdentity: "remote:ssh:h:22:u:/x", runnerTaskId: "t" }), /cannot move a task back/u);
});
