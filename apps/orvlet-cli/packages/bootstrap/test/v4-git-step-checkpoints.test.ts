// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-git-step-checkpoints.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Git step checkpoints"): through the real protocol
// agent with a scripted model on 127.0.0.1 in a Git workspace, a file changed by a shell command and a
// later commit show at the right steps; the user's HEAD, refs, index and stash are untouched by the
// checkpoints, no hook runs for them, ignored files are left out, and deleting the task deletes its refs.
// The user's repository gets no checkpoint ref or object (`for-each-ref`, `cat-file -e`, `log --all`):
// they live in Orvlet's own store under the isolated home ("Where checkpoints are kept"). The interrupted-turn
// snapshot ref (`refs/orvlet/snapshots/`, specs/interrupted-turns.md) is a separate feature and still lives
// in the user's repository; it is left out of the comparison.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

const run = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // The test's own reads (status) must not refresh the index they compare.
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, env: GIT_ENV })).stdout;
}

let harness: ProtocolAgentHarness;
let marker: string;
const script: ModelStep[] = [];

before(async () => {
  marker = await mkdtemp(join(tmpdir(), "orvlet-hook-marker-"));
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    prepareHome: async (home) => {
      const ws = home.workspace;
      await git(ws, "init", "-q", "-b", "main");
      await writeFile(join(ws, "tracked.txt"), "T0\n");
      await writeFile(join(ws, "gone.txt"), "G\n");
      await writeFile(join(ws, "old-name.txt"), "R\n");
      await writeFile(join(ws, ".gitignore"), ".env\n");
      await writeFile(join(ws, ".env"), "SECRET=one\n");
      await git(ws, "add", "-A");
      await git(ws, "commit", "-q", "-m", "initial");
      // A hook that notes any update of Orvlet's private refs: checkpoints must never run hooks.
      const hook = join(ws, ".git", "hooks", "reference-transaction");
      await writeFile(hook, `#!/bin/sh\nif grep -q refs/orvlet; then echo ran >> "${join(marker, "hook-ran")}"; fi\nexit 0\n`);
      await chmod(hook, 0o755);
    },
  });
});

after(async () => {
  await harness.close();
  await rm(marker, { recursive: true, force: true });
});

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 60_000);
  await harness.host.waitFor(() => harness.host.control(sessionId)?.phase !== "running", 10_000, "idle");
}

const tool = (name: string, args: Record<string, unknown>): ModelStep => ({ toolCall: { name, arguments: args } });

interface FileState {
  files: Array<{ path: string; content?: string | null; omitted?: string }>;
  notTracked: Array<{ path: string }>;
  git?: { commit: string; head: string | null; skippedFiles: string[] } | null;
  gitUnavailable?: string;
}

async function fileState(sessionId: string, checkpointId: string): Promise<FileState> {
  const response = await harness.host.call("v4/conversation/checkpointFileState", { sessionId, checkpointId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as FileState;
}

function contents(state: FileState): Record<string, string | null> {
  return Object.fromEntries(state.files.map((file) => [file.path, file.omitted ? `<${file.omitted}>` : (file.content ?? null)]));
}

/** What the checkpoints must never change. */
async function repoState(ws: string): Promise<Record<string, string>> {
  const refs = (await git(ws, "for-each-ref", "--format=%(refname) %(objectname)"))
    .split("\n")
    .filter((line) => line && !line.startsWith("refs/orvlet/snapshots/"))
    .join("\n");
  const index = createHash("sha256").update(await readFile(join(ws, ".git", "index"))).digest("hex");
  const stash = await git(ws, "stash", "list").catch(() => "");
  return { head: (await git(ws, "rev-parse", "HEAD")).trim(), symbolic: (await git(ws, "symbolic-ref", "HEAD")).trim(), refs, index, stash };
}

/** Orvlet's checkpoint store of the workspace (one per repository) in the isolated home. */
async function storeDir(): Promise<string> {
  const root = join(harness.home.home, ".orvlet", "cli", "checkpoints");
  const stores = (await readdir(root)).filter((name) => name.endsWith(".git"));
  assert.equal(stores.length, 1, stores.join(", "));
  return join(root, stores[0]!);
}

test("shell edits and a later commit show at the right steps without touching the user's repository", { timeout: 240_000 }, async () => {
  const ws = harness.home.workspace;
  // The user allows the shell step's file deletion when asked (Orvlet asks before every permanent deletion).
  harness.host.serverResponders.set("interaction/requestPermission", () => ({ decision: "allow" }));
  const ack = await harness.host.command("createSession", null, { workspaceId: ws, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const initialHead = (await git(ws, "rev-parse", "HEAD")).trim();
  const before = await repoState(ws);

  await turn(sessionId, "Edit with the shell.", [
    tool("Write", { file_path: join(ws, "a.txt"), content: "A1\n" }),
    tool("Bash", { command: "printf 'T1\\n' > tracked.txt && rm gone.txt && mv old-name.txt new-name.txt && printf 'B\\000\\001' > bin.dat" }),
  ], "Edited.");
  // The checkpoints changed nothing of the user's: HEAD, branch, refs, index bytes, stash.
  assert.deepEqual(await repoState(ws), before);
  const status = await git(ws, "status", "--porcelain=v1");
  assert.ok(status.split("\n").filter(Boolean).every((line) => line[0] === " " || line[0] === "?"), `nothing staged:\n${status}`);

  await turn(sessionId, "Commit, then add c.", [
    tool("Bash", { command: "git -c user.name=Agent -c user.email=agent@example.invalid add -A && git -c user.name=Agent -c user.email=agent@example.invalid commit -q -m later" }),
    tool("Write", { file_path: join(ws, "c.txt"), content: "C\n" }),
  ], "Committed.");
  const committedHead = (await git(ws, "rev-parse", "HEAD")).trim();
  assert.notEqual(committedHead, initialHead);

  const listed = await harness.host.call("v4/conversation/checkpoints", { sessionId });
  assert.equal(listed.error, undefined, JSON.stringify(listed.error));
  const items = (listed.result as { items: Array<{ id: string; kind: string; turnIndex?: number; stepIndex?: number }> }).items;
  const turns = items.filter((item) => item.kind === "turn");
  const steps = items.filter((item) => item.kind === "step");
  const debug = JSON.stringify(items.map((item) => [item.kind, item.id, item.turnIndex, item.stepIndex]));
  assert.equal(turns.length, 2, debug);
  const turnOneSteps = steps.filter((item) => item.turnIndex === 1);
  const turnTwoSteps = steps.filter((item) => item.turnIndex === 2);
  assert.equal(turnOneSteps.length, 2, `one step per tool batch: ${debug}`);
  assert.equal(turnTwoSteps.length, 2, `the commit step is listed too: ${debug}`);

  const start = await fileState(sessionId, "start");
  assert.equal(start.git?.head, initialHead);
  assert.equal(contents(start)["tracked.txt"], "T0\n");
  assert.equal(contents(start)["a.txt"], null);

  const afterWrite = await fileState(sessionId, turnOneSteps[0]!.id);
  assert.equal(contents(afterWrite)["a.txt"], "A1\n");
  assert.equal(contents(afterWrite)["tracked.txt"], "T0\n", "the shell edit comes in the next step");

  const afterShell = await fileState(sessionId, turnOneSteps[1]!.id);
  const shell = contents(afterShell);
  assert.ok(afterShell.git, JSON.stringify(afterShell));
  assert.equal(afterShell.git?.head, initialHead, "before the commit");
  assert.equal(shell["tracked.txt"], "T1\n");
  assert.equal(shell["gone.txt"], null);
  assert.equal(shell["old-name.txt"], null);
  assert.equal(shell["new-name.txt"], "R\n");
  assert.equal(shell["bin.dat"], "<binary>");
  assert.equal(shell["c.txt"], null, "a later file does not exist yet");
  assert.equal(shell[".env"], undefined, "ignored files are never captured");
  assert.ok(!afterShell.notTracked.some((entry) => entry.path === "tracked.txt"));

  const afterCommit = await fileState(sessionId, turnTwoSteps[0]!.id);
  assert.equal(afterCommit.git?.head, committedHead, "the commit step's checkpoint has the new HEAD");
  assert.equal(contents(afterCommit)["tracked.txt"], "T1\n");
  const end = await fileState(sessionId, turns[1]!.id);
  assert.equal(contents(end)["c.txt"], "C\n");
  assert.equal(await stat(join(marker, "hook-ran")).then(() => true, () => false), false, "no hook ran for a checkpoint");
  const logAll = await git(ws, "log", "--all", "--format=%H");
  for (const state of [start, afterWrite, afterShell, afterCommit, end]) {
    const commit = state.git!.commit;
    await assert.rejects(git(ws, "cat-file", "-e", commit), `checkpoint ${commit} is not in the user's repository`);
    assert.equal(logAll.includes(commit), false, "git log --all in the user's repository never shows a checkpoint");
  }

  assert.equal((await git(ws, "for-each-ref", "refs/orvlet/")).trim(), "", "no checkpoint ref in the user's repository");
  const store = await storeDir();
  const refs = (await git(store, "for-each-ref", "--format=%(refname)", "refs/orvlet/checkpoints/")).split("\n").filter(Boolean);
  assert.ok(refs.length >= 6, `a turn-start and an after-batch checkpoint each: ${refs.join(", ")}`);
  const deleted = await harness.host.call("task/deleteHistory", { workspacePath: ws, taskIds: [sessionId] });
  assert.equal(deleted.error, undefined, JSON.stringify(deleted.error));
  assert.deepEqual((deleted.result as { refused: unknown[] }).refused, []);
  const left = (await git(store, "for-each-ref", "--format=%(refname)", "refs/orvlet/checkpoints/")).split("\n").filter(Boolean);
  assert.deepEqual(left, [], "deleting the task deleted its checkpoint refs");
});
