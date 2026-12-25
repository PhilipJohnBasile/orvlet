// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/runner-tasks.test.ts
// specs/cloud-runner-sessions.md: `orvlet env run` moves a local task (snapshot + conversation) to a
// runner reached over an unprivileged sshd on 127.0.0.1, `orvlet exec` continues it there against a
// scripted model, and `orvlet env fetch` brings the work back as a new local branch without touching
// the user's branch, index or files; `orvlet env diff` shows only the runner's changes and
// `orvlet env apply` writes them into the working tree. The runner is this Mac with a scratch HOME.
// Needs the CLI built (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel, type ModelStep } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { sshdAvailable } from "./support/unprivilegedSshd.ts";
import { runnerTestsEnabled, startTestRunner, type TestRunner } from "./support/runnerEnvironment.ts";

const enabled = runnerTestsEnabled && sshdAvailable;
let runner: TestRunner;
let localModel: FakeModel;
let runnerModel: FakeModel;
let hold: Promise<void> | undefined;

/** The runner's model writes a file into the task's work folder, named after the task id. */
async function runnerResponder(body: Record<string, unknown>, index: number): Promise<ModelStep> {
  const text = JSON.stringify(body.messages ?? []);
  const id = /Orvlet runner task (r-[0-9a-f]{12})/u.exec(text)?.[1];
  if (text.includes("HOLD THIS TASK")) await hold;
  const toolResults = (body.messages as Array<{ role: string }> | undefined)?.filter((message) => message.role === "tool").length ?? 0;
  if (toolResults === 0 && id) {
    const work = join(runner.sshd.home, "runners", "app", ".orvlet", "runner-tasks", id, "work");
    // A new file each time: the agent refuses to overwrite a file it has not read.
    const file = text.includes("WITH HISTORY") ? "history-output.txt" : "runner-output.txt";
    return { toolCall: { name: "Write", arguments: { file_path: join(work, file), content: `made on the runner by ${id}\n` } } };
  }
  void index;
  return { text: "Runner done." };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

before(async () => {
  if (!enabled) return;
  localModel = await startFakeModel([{ text: "We should rename the heading to Overview." }]);
  runnerModel = await startFakeModel(runnerResponder);
  runner = await startTestRunner({ localModelPort: localModel.port, runnerModelPort: runnerModel.port });
});
after(async () => {
  if (!enabled) return;
  await runner.stop();
  await localModel.close();
  await runnerModel.close();
});

async function waitForState(id: string, state: string, timeoutMs = 90_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await runner.cli(["env", "task", id, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const detail = JSON.parse(result.stdout) as { live?: { state?: string } };
    if (detail.live?.state === state) return detail as Record<string, unknown>;
    if (Date.now() > deadline) assert.fail(`Runner task ${id} did not reach ${state}: ${result.stdout}`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

test("a local task moves to the runner, continues there, and comes back as a branch", { skip: !enabled, timeout: 240_000 }, async () => {
  const workspace = runner.local.workspace;
  git(workspace, "init", "-q", "-b", "main");
  await writeFile(join(workspace, "README.md"), "# Title\n");
  git(workspace, "add", "README.md");
  git(workspace, "commit", "-q", "-m", "first");
  const base = git(workspace, "rev-parse", "HEAD").trim();

  // A local task in this folder, whose conversation travels with the snapshot.
  const local = await runner.cli(["exec", "--cwd", workspace, "--json", "Plan the refactor of the README"]);
  assert.equal(local.code, 0, local.stderr);
  const localSessionId = (JSON.parse(local.stdout.trim().split("\n").at(-1)!) as { sessionId: string }).sessionId;

  // Uncommitted work: a change, an untracked file and a secret file.
  await writeFile(join(workspace, "README.md"), "# Title\n\nChanged locally.\n");
  await writeFile(join(workspace, "notes.txt"), "untracked notes\n");
  await writeFile(join(workspace, ".env"), "API_TOKEN=do-not-send\n");
  const statusBefore = git(workspace, "status", "--porcelain");
  const indexBefore = git(workspace, "ls-files", "--stage");

  assert.equal((await runner.addEnvironment("build", "~/runners/app")).code, 0);
  const started = await runner.cli(["env", "run", "build", "--from-session", localSessionId, "Rename the heading as planned"]);
  assert.equal(started.code, 0, started.stderr);
  assert.match(started.stderr, /Left out \(may contain secrets\): \.env/u);
  const id = /Started runner task (r-[0-9a-f]{12}) on build \(ssh:\/\/runner\/~\/runners\/app\) in edit mode\./u.exec(started.stdout)?.[1];
  assert.ok(id, started.stdout);

  const detail = await waitForState(id, "finished");
  assert.deepEqual(detail.live, { state: "finished", exitCode: 0 });
  assert.match(String(detail.remoteSessionId), /\S+/u);
  assert.equal(detail.lastMessage, "Runner done.");
  assert.equal(detail.localSessionId, localSessionId);

  // What the runner received.
  const taskFolder = join(runner.sshd.home, "runners", "app", ".orvlet", "runner-tasks", id);
  const prompt = await readFile(join(taskFolder, "prompt.txt"), "utf8");
  assert.match(prompt, /moved to this runner from another computer \(Orvlet runner task r-/u);
  assert.match(prompt, /\.orvlet-handoff\/conversation\.md; read it first/u);
  assert.match(prompt, /Rename the heading as planned/u);
  const conversation = await readFile(join(taskFolder, "work", ".orvlet-handoff", "conversation.md"), "utf8");
  assert.match(conversation, /## User\n\nPlan the refactor of the README/u);
  assert.match(conversation, /## Assistant\n\nWe should rename the heading to Overview\./u);
  assert.equal(await readFile(join(taskFolder, "work", "README.md"), "utf8"), "# Title\n\nChanged locally.\n");
  assert.equal(await readFile(join(taskFolder, "work", "notes.txt"), "utf8"), "untracked notes\n");
  assert.equal(existsSync(join(taskFolder, "work", ".env")), false, "the secret file stayed on this Mac");
  // No history by default: the runner has the snapshot commit only, without a parent.
  const runnerGit = (...args: string[]) =>
    execFileSync("git", ["-C", join(taskFolder, "work"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  assert.equal(runnerGit("rev-list", "--count", "--all"), "1");
  assert.match(JSON.stringify(runnerModel.turnRequests[0]?.messages ?? []), /Rename the heading as planned/u);

  const listed = await runner.cli(["env", "tasks"]);
  assert.match(listed.stdout, new RegExp(`^${id}\\tbuild\\t\\S+\\tfinished \\(exit code 0\\)$`, "mu"));

  const fetched = await runner.cli(["env", "fetch", id]);
  assert.equal(fetched.code, 0, fetched.stderr);
  assert.match(fetched.stdout, new RegExp(`Fetched ${id} into the branch orvlet/runner-${id}\\. Your current branch and files are unchanged\\.`, "u"));
  const branch = `orvlet/runner-${id}`;
  assert.equal(git(workspace, "show", `${branch}:runner-output.txt`), `made on the runner by ${id}\n`);
  assert.equal(git(workspace, "show", `${branch}:README.md`), "# Title\n\nChanged locally.\n");
  assert.equal(git(workspace, "show", `${branch}:notes.txt`), "untracked notes\n");
  assert.doesNotMatch(git(workspace, "ls-tree", "-r", "--name-only", branch), /\.env|\.orvlet-handoff/u);
  assert.equal(git(workspace, "merge-base", "--is-ancestor", base, branch), "");
  // Replayed as one commit on the base commit.
  assert.equal(git(workspace, "rev-parse", `${branch}^`).trim(), base);
  // The user's own state is untouched.
  assert.equal(git(workspace, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.equal(git(workspace, "rev-parse", "HEAD").trim(), base);
  assert.equal(git(workspace, "status", "--porcelain"), statusBefore);
  assert.equal(git(workspace, "ls-files", "--stage"), indexBefore);
  assert.equal(await readFile(join(workspace, ".env"), "utf8"), "API_TOKEN=do-not-send\n");
  assert.match((await runner.cli(["env", "tasks"])).stdout, new RegExp(`fetched into ${branch}`, "u"));

  // Only the runner's changes (specs/cloud-runner-sessions.md, "Changes and apply").
  const diff = await runner.cli(["env", "diff", id]);
  assert.equal(diff.code, 0, diff.stderr);
  assert.match(diff.stdout, /^diff --git a\/runner-output\.txt b\/runner-output\.txt$/mu);
  assert.match(diff.stdout, new RegExp(`^\\+made on the runner by ${id}$`, "mu"));
  assert.doesNotMatch(diff.stdout, /README|notes\.txt|\.env|API_TOKEN/u);
  const stat = await runner.cli(["env", "diff", id, "--stat"]);
  assert.match(stat.stdout, /runner-output\.txt \| 1 \+\n 1 file changed, 1 insertion\(\+\)/u);

  const applied = await runner.cli(["env", "apply", id]);
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, new RegExp(`^Applied ${id} to .+: 1 file changed\\. Nothing was committed\\.$`, "mu"));
  assert.equal(await readFile(join(workspace, "runner-output.txt"), "utf8"), `made on the runner by ${id}\n`);
  // The working tree gained the file, untracked; HEAD, branch and index did not change.
  assert.equal(git(workspace, "rev-parse", "HEAD").trim(), base);
  assert.equal(git(workspace, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.equal(git(workspace, "ls-files", "--stage"), indexBefore);
  assert.match(git(workspace, "status", "--porcelain"), /^\?\? runner-output\.txt$/mu);
  assert.equal(await readFile(join(workspace, "README.md"), "utf8"), "# Title\n\nChanged locally.\n");
  assert.match((await runner.cli(["env", "tasks"])).stdout, new RegExp(`fetched into ${branch}\tapplied \\S+`, "u"));
  const again = await runner.cli(["env", "apply", id]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /The runner's changes are already in your files\./u);
});

test("fetch refuses a running task; a changed environment is not queried for old records", { skip: !enabled, timeout: 240_000 }, async () => {
  let release!: () => void;
  hold = new Promise<void>((done) => (release = done));
  const started = await runner.cli(["env", "run", "build", "HOLD THIS TASK"]);
  assert.equal(started.code, 0, started.stderr);
  const id = /Started runner task (r-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
  assert.ok(id);
  await waitForState(id, "running");
  const refused = await runner.cli(["env", "fetch", id]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /is still running\. Fetch it when it has finished\./u);
  release();
  await waitForState(id, "finished");

  // The same name now points at another folder: the old record is shown, never queried there.
  assert.equal((await runner.addEnvironment("build", "~/runners/other", ["--replace"])).code, 0);
  const shown = await runner.cli(["env", "task", id]);
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, new RegExp(`${id} on build: recorded for ssh://runner/~/runners/app; not queried\\.`, "u"));
  assert.match((await runner.cli(["env", "tasks"])).stdout, /recorded for ssh:\/\/runner\/~\/runners\/app/u);
  const notFetched = await runner.cli(["env", "fetch", id]);
  assert.equal(notFetched.code, 1);
  assert.match(notFetched.stderr, /recorded for ssh:\/\/runner\/~\/runners\/app; nothing was fetched/u);
});

test("run needs a repository with a commit and an instruction or a conversation", { skip: !enabled }, async () => {
  const empty = join(runner.local.home, "not-a-repo");
  execFileSync("mkdir", ["-p", empty]);
  const outside = await runner.cli(["env", "run", "build", "--cwd", empty, "Do it"]);
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /needs a Git repository with at least one commit/u);
  const bare = await runner.cli(["env", "run", "build"]);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /needs an instruction, --from-session <id> or --continue/u);
});

test("with history: fetch keeps the result as the branch and its own ref; diff and apply use it", { skip: !enabled, timeout: 240_000 }, async () => {
  const workspace = runner.local.workspace;
  // The first test applied runner-output.txt (untracked); it travels in this snapshot unchanged.
  const head = git(workspace, "rev-parse", "HEAD").trim();
  assert.equal((await runner.addEnvironment("hist", "~/runners/app")).code, 0);
  const started = await runner.cli(["env", "run", "hist", "--with-history", "WITH HISTORY: add the history output file"]);
  assert.equal(started.code, 0, started.stderr);
  assert.match(started.stderr, /Sending the repository's history/u);
  const id = /Started runner task (r-[0-9a-f]{12})/u.exec(started.stdout)?.[1];
  assert.ok(id, started.stdout);
  await waitForState(id, "finished");
  const fetched = await runner.cli(["env", "fetch", id]);
  assert.equal(fetched.code, 0, fetched.stderr);
  const branch = `orvlet/runner-${id}`;
  assert.equal(git(workspace, "rev-parse", branch).trim(), git(workspace, "rev-parse", `refs/orvlet/result/${id}`).trim());
  assert.equal(git(workspace, "merge-base", "--is-ancestor", head, branch), "", "the history reaches the local HEAD");
  const diff = await runner.cli(["env", "diff", id]);
  assert.equal(diff.code, 0, diff.stderr);
  assert.match(diff.stdout, /^diff --git a\/history-output\.txt b\/history-output\.txt$/mu);
  assert.match(diff.stdout, new RegExp(`^\\+made on the runner by ${id}$`, "mu"));
  assert.doesNotMatch(diff.stdout, /runner-output\.txt|README/u, "the snapshot's own files are not the runner's changes");
  const applied = await runner.cli(["env", "apply", id]);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(await readFile(join(workspace, "history-output.txt"), "utf8"), `made on the runner by ${id}\n`);
  assert.equal(git(workspace, "rev-parse", "HEAD").trim(), head);
});
