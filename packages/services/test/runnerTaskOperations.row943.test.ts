// specs/cloud-runner-sessions.md, "Desktop: Runner tasks" (row 943): the Local Host's runner task
// methods on IEnvironmentService. Always: request validation, the remote-Host refusal, project
// scope, and local diff/apply through the service. Opt-in (ORVLET_TEST_SSHD=1, the built CLI on the
// runner): submit to a loopback sshd runner, list with status, read, fetch, diff and apply.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { writeRunnerEnvironments } from "@orvlet/shared/node/runner-environments";
import { saveRecord, snapshotWorkingTree, type RunnerTaskRecord } from "@orvlet/shared/node/runner-tasks";
import { RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES } from "@orvlet/shared";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import { withRunnerEnvironmentOperations } from "../src/environments/runnerEnvironmentManagement.row944.js";
import { createRunnerTaskService, runnerTaskOperations, withRunnerTaskOperations } from "../src/environments/runnerTaskOperations.js";
import { sshdAvailable } from "../../../tests/support/unprivilegedSshd.js";

const scratch: string[] = [];
after(async () => {
  for (const folder of scratch) await rm(folder, { recursive: true, force: true });
});

const IDENTITY = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
function git(cwd: string, args: string[], input?: Buffer): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", input, env: { ...process.env, ...IDENTITY } });
}

async function project(base: string, name: string): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  await writeFile(join(root, "README.md"), `# ${name}\n`);
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-q", "-m", "first"]);
  return root;
}

interface Setup {
  base: string;
  env: NodeJS.ProcessEnv;
  records: string;
  /** A fake ssh that records every call and fails like an unreachable host. */
  sshProgram: string;
  sshCalls: string;
}

async function setup(): Promise<Setup> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-runner-tasks-row943-")));
  scratch.push(base);
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  const sshCalls = join(base, "ssh-calls");
  const sshProgram = join(base, "fake-ssh");
  await writeFile(sshProgram, `#!/bin/sh\necho "$@" >> ${sshCalls}\necho "ssh: connect to host runner port 22: Connection refused" >&2\nexit 255\n`, { mode: 0o755 });
  return { base, env: { ...process.env, HOME: home }, records: join(home, ".orvlet", "cli", "runner-tasks.json"), sshProgram, sshCalls };
}

/** A task of `root` with a result made as the runner makes it, recorded as `fetch` records it. */
async function fetchedRecord(s: Setup, root: string, id: string, files: Record<string, string>): Promise<RunnerTaskRecord> {
  const snapshot = await snapshotWorkingTree({ cwd: root, env: s.env, ref: `refs/orvlet/runner/${id}`, message: "snapshot" });
  const index = join(root, ".git", `index-${id}`);
  const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
  execFileSync("git", ["read-tree", snapshot.commit], { cwd: root, env });
  for (const [path, content] of Object.entries(files)) {
    const blob = git(root, ["hash-object", "-w", "--stdin"], Buffer.from(content)).trim();
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { cwd: root, env });
  }
  const tree = execFileSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" }).trim();
  const result = git(root, ["commit-tree", tree, "-p", snapshot.commit, "-m", "runner work"]).trim();
  const record: RunnerTaskRecord = {
    id,
    environment: "build",
    runnerIdentity: "ssh://runner/~/runners/app",
    remotePath: `~/runners/app/.orvlet/runner-tasks/${id}`,
    localRoot: snapshot.root,
    snapshotRef: `refs/orvlet/runner/${id}`,
    snapshotCommit: snapshot.commit,
    baseCommit: snapshot.baseCommit,
    snapshotHistory: false,
    mode: "edit",
    startedAt: `2026-10-09T0${id.endsWith("1") ? 1 : 2}:00:00.000Z`,
    fetchedBranch: `orvlet/runner-${id}`,
    resultCommit: result,
  };
  await saveRecord(s.records, record);
  return record;
}

test("malformed requests are refused before any file, Git or ssh is touched", async () => {
  const s = await setup();
  const service = createRunnerTaskService({ env: s.env, sshProgram: s.sshProgram });
  const root = await project(s.base, "app");
  const valid = { workspacePath: root, environment: "build", expectedIdentity: "ssh://runner/~/w", instruction: "Do it", mode: "edit", history: false };
  for (const request of [
    {},
    { workspacePath: "" },
    { workspacePath: root, extra: true },
  ]) {
    await assert.rejects(service.listRunnerTasks(request as never), /^RunnerTaskError: The runner task request is not valid: /u);
  }
  for (const request of [
    { ...valid, instruction: "   " },
    { ...valid, mode: "root" },
    { ...valid, history: "yes" },
    { ...valid, expectedIdentity: undefined },
    { ...valid, instruction: "x".repeat(100_001) },
    { ...valid, conversation: "smuggled" },
  ]) {
    await assert.rejects(service.startRunnerTask(request as never), /^RunnerTaskError: The runner task request is not valid: /u);
  }
  for (const method of ["getRunnerTask", "fetchRunnerTask", "diffRunnerTask", "applyRunnerTask"] as const) {
    await assert.rejects(service[method]({ workspacePath: root, id: "r-1" } as never), /r- and 12 hexadecimal characters/u);
    await assert.rejects(service[method]({ id: "r-000000000001" } as never), /not valid: workspacePath/u);
  }
  assert.equal(existsSync(s.records), false, "no records file was written");
  assert.equal(existsSync(s.sshCalls), false, "ssh never ran");
  assert.equal(git(root, ["for-each-ref", "refs/orvlet"]), "", "no snapshot ref was made");
});

test("IEnvironmentService carries the runner task operations; a remote Host refuses them", async () => {
  const composed = withRunnerTaskOperations(
    withRunnerEnvironmentOperations(
      createEnvironmentService({
        records: createMemoryProjectEnvironmentRecordStore(),
        folderTrust: { isAutomationAllowed: async () => false },
      }),
      undefined,
    ),
    undefined,
  );
  for (const method of ["listRunnerTasks", "startRunnerTask", "getRunnerTask", "fetchRunnerTask", "diffRunnerTask", "applyRunnerTask"] as const) {
    assert.equal(typeof composed[method], "function", method);
  }
  assert.equal(typeof composed.listRunnerEnvironments, "function");
  composed.disposeAll();
  const remote = runnerTaskOperations(null);
  for (const method of ["listRunnerTasks", "startRunnerTask", "getRunnerTask", "fetchRunnerTask", "diffRunnerTask", "applyRunnerTask"] as const) {
    await assert.rejects(remote[method]({} as never), /^RunnerTaskError: Runner tasks are managed by the Local Host on this Mac\.$/u);
  }
});

test("project scope: a folder outside Git lists nothing, another project's task is refused", async () => {
  const s = await setup();
  const service = createRunnerTaskService({ env: s.env, sshProgram: s.sshProgram });
  const plain = join(s.base, "plain");
  await mkdir(plain, { recursive: true });
  assert.deepEqual(await service.listRunnerTasks({ workspacePath: plain }), { repositoryRoot: null, tasks: [] });
  await assert.rejects(
    service.startRunnerTask({ workspacePath: plain, environment: "build", expectedIdentity: "ssh://runner/~/w", instruction: "Do it", mode: "edit", history: false }),
    /^RunnerTaskError: This project is not a Git repository with a commit; runner tasks snapshot a Git repository\.$/u,
  );

  const first = await project(s.base, "first");
  const second = await project(s.base, "second");
  const task = await fetchedRecord(s, first, "r-000000000001", { "out.txt": "out\n" });
  for (const method of ["getRunnerTask", "fetchRunnerTask", "diffRunnerTask", "applyRunnerTask"] as const) {
    await assert.rejects(
      service[method]({ workspacePath: second, id: task.id }),
      new RegExp(`^RunnerTaskError: Runner task ${task.id} was started from ${first}, not from this project\\.$`, "u"),
    );
  }
  assert.deepEqual((await service.listRunnerTasks({ workspacePath: second, status: false })).tasks, []);
  // A subfolder of the first project is the same repository.
  await mkdir(join(first, "sub"), { recursive: true });
  const listed = await service.listRunnerTasks({ workspacePath: join(first, "sub"), status: false });
  assert.equal(listed.repositoryRoot, first);
  assert.deepEqual(listed.tasks.map((summary) => summary.id), [task.id]);
  assert.equal(existsSync(s.sshCalls), false, "nothing connected");
  assert.equal(existsSync(join(second, "out.txt")), false);
});

test("listing asks each runner once; removed and unreachable runners are notes, not errors", async () => {
  const s = await setup();
  const service = createRunnerTaskService({ env: s.env, sshProgram: s.sshProgram });
  const root = await project(s.base, "app");
  await fetchedRecord(s, root, "r-000000000001", { "a.txt": "a\n" });
  await fetchedRecord(s, root, "r-000000000002", { "b.txt": "b\n" });
  const removed = await service.listRunnerTasks({ workspacePath: root });
  assert.deepEqual(removed.tasks.map((task) => [task.id, task.note, task.live]), [
    ["r-000000000002", "environment build was removed", null],
    ["r-000000000001", "environment build was removed", null],
  ]);
  assert.equal(existsSync(s.sshCalls), false, "a removed environment is never queried");
  await writeRunnerEnvironments(join(s.env.HOME!, ".orvlet", "cli", "runner-environments.json"), [
    { name: "build", host: "runner", directory: "~/runners/app" },
  ]);
  const unreachable = await service.listRunnerTasks({ workspacePath: root });
  assert.deepEqual(unreachable.tasks.map((task) => task.note), ["runner not reachable", "runner not reachable"]);
  assert.equal((await readFile(s.sshCalls, "utf8")).trim().split("\n").length, 1, "one connection for the environment");
  await assert.rejects(service.getRunnerTask({ workspacePath: root, id: "r-000000000001" }), /Could not connect to the runner: ssh: connect to host runner port 22: Connection refused\nCould not read the runner task on build\./u);
  await assert.rejects(service.fetchRunnerTask({ workspacePath: root, id: "r-000000000001" }), /Could not read the runner task on build\./u);
});

test("diff and apply through the service: bounded patch for display, working tree only", async () => {
  const s = await setup();
  const service = createRunnerTaskService({ env: s.env, sshProgram: s.sshProgram });
  const root = await project(s.base, "app");
  const big = `${"0123456789abcdef".repeat(4)}\n`.repeat(50_000);
  const task = await fetchedRecord(s, root, "r-000000000001", { "big.txt": big, "small.txt": "small\n" });
  const diff = await service.diffRunnerTask({ workspacePath: root, id: task.id });
  assert.deepEqual(diff.files.map((file) => [file.path, file.added]).sort(), [["big.txt", 50_000], ["small.txt", 1]]);
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.patch) <= RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES);
  assert.ok(diff.patch.endsWith("\n"));
  assert.equal(diff.task.fetchedBranch, `orvlet/runner-${task.id}`);
  const head = git(root, ["rev-parse", "HEAD"]);
  const applied = await service.applyRunnerTask({ workspacePath: root, id: task.id });
  assert.equal(applied.changed, true);
  assert.equal(await readFile(join(root, "big.txt"), "utf8"), big);
  assert.equal(git(root, ["rev-parse", "HEAD"]), head);
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "");
  assert.match(String(applied.task.appliedAt), /^2026|^\d{4}-/u);
  assert.equal(existsSync(s.sshCalls), false, "diff and apply are local");
});

const sshdEnabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

test("submit to a loopback runner, list with status, read, fetch, diff and apply (opt-in sshd)", { skip: !sshdEnabled, timeout: 240_000 }, async () => {
  const { startFakeModel } = await import("../../../apps/orvlet-cli/packages/cli/test/headless-harness.ts");
  const { startTestRunner } = await import("../../../tests/support/runnerEnvironment.ts");
  const runnerModel = await startFakeModel(async (body: Record<string, unknown>) => {
    const text = JSON.stringify(body.messages ?? []);
    const id = /Orvlet runner task (r-[0-9a-f]{12})/u.exec(text)?.[1];
    const toolResults = (body.messages as Array<{ role: string }> | undefined)?.filter((message) => message.role === "tool").length ?? 0;
    if (toolResults === 0 && id) {
      const work = join(runner.sshd.home, "runners", "app", ".orvlet", "runner-tasks", id, "work");
      return { toolCall: { name: "Write", arguments: { file_path: join(work, "runner-output.txt"), content: `made on the runner by ${id}\n` } } };
    }
    return { text: "Runner done." };
  });
  const runner = await startTestRunner({ runnerModelPort: runnerModel.port });
  try {
    const root = runner.local.workspace;
    git(root, ["init", "-q", "-b", "main"]);
    await writeFile(join(root, "README.md"), "# Title\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-q", "-m", "first"]);
    await writeFile(join(root, "README.md"), "# Title\n\nChanged locally.\n");
    await writeFile(join(root, ".env"), "API_TOKEN=do-not-send\n");
    assert.equal((await runner.addEnvironment("build", "~/runners/app")).code, 0);
    const env = { ...runner.local.env };
    delete env.SSH_AUTH_SOCK;
    const service = createRunnerTaskService({ env });

    const started = await service.startRunnerTask({
      workspacePath: root,
      environment: "build",
      expectedIdentity: "ssh://runner/~/runners/app",
      instruction: "Add the runner output file",
      mode: "edit",
      history: false,
    });
    assert.deepEqual(started.leftOut, [".env"]);
    const id = started.task.id;
    let status = "";
    for (let attempt = 0; attempt < 180 && status !== "finished"; attempt += 1) {
      const listed = await service.listRunnerTasks({ workspacePath: root });
      assert.deepEqual(listed.tasks.map((task) => task.id), [id]);
      status = listed.tasks[0]!.live?.state ?? `note: ${listed.tasks[0]!.note}`;
      if (status !== "finished") await new Promise((done) => setTimeout(done, 500));
    }
    assert.equal(status, "finished");
    const detail = await service.getRunnerTask({ workspacePath: root, id });
    assert.deepEqual(detail.task.live, { state: "finished", exitCode: 0 });
    assert.equal(detail.lastMessage, "Runner done.");
    assert.match(String(detail.remoteSessionId), /\S/u);

    const fetched = await service.fetchRunnerTask({ workspacePath: root, id });
    assert.equal(fetched.branch, `orvlet/runner-${id}`);
    assert.equal(existsSync(join(root, "runner-output.txt")), false, "fetch does not change the working tree");
    const diff = await service.diffRunnerTask({ workspacePath: root, id });
    assert.deepEqual(diff.files.map((file) => file.path), ["runner-output.txt"]);
    assert.doesNotMatch(diff.patch, /Changed locally|API_TOKEN/u);
    const head = git(root, ["rev-parse", "HEAD"]);
    const applied = await service.applyRunnerTask({ workspacePath: root, id });
    assert.equal(applied.changed, true);
    assert.equal(await readFile(join(root, "runner-output.txt"), "utf8"), `made on the runner by ${id}\n`);
    assert.equal(await readFile(join(root, "README.md"), "utf8"), "# Title\n\nChanged locally.\n");
    assert.equal(git(root, ["rev-parse", "HEAD"]), head);
    assert.equal(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
    // One records file: the CLI lists what the desktop started, fetched and applied.
    const cli = await runner.cli(["env", "tasks"]);
    assert.match(cli.stdout, new RegExp(`^${id}\\tbuild\\t\\S+\\tfinished \\(exit code 0\\)\\tfetched into orvlet/runner-${id}\\tapplied \\S+$`, "mu"));
  } finally {
    await runner.stop();
    await runnerModel.close();
  }
});
