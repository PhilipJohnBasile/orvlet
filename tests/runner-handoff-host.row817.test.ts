// Run with: pnpm exec tsx --test tests/runner-handoff-host.row817.test.ts
// Ledger row 817, specs/cloud-runner-sessions.md "Desktop: Move to runner", step 3: the window Host's
// copy of a local project to a new runner folder. The backend runs its commands in /bin/sh on this
// Mac with a scratch HOME as the runner's home (the real SSH path is in
// tests/runner-move-task.row817.test.ts): the files Git sees arrive (uncommitted change, untracked
// file, symbolic link as a link), `.env`, ignored files and a nested repository do not, an existing
// folder is refused untouched, a folder that is not a Git repository is refused, invalid requests
// run nothing, and the staged archive never stays behind.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createRunnerHandoffHostService, RUNNER_HANDOFF_STAGING_RELATIVE } from "../packages/desktop/src/host/runnerHandoffHost.ts";
import { runnerShellBackend as shellBackend } from "./support/runnerShellBackend.ts";

const exec = promisify(execFile);
const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];
const TASK = "task1234-abcd";

/** The Local Host's task check: only `TASK` of these local projects is a local task. */
function localTasks(...projects: string[]) {
  const asked: Array<{ workspacePath: string; taskId: string }> = [];
  return {
    asked,
    isLocalTask: async (params: { workspacePath: string; taskId: string }) => {
      asked.push(params);
      return params.taskId === TASK && projects.includes(params.workspacePath);
    },
  };
}

async function fixture(t: { after(callback: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-handoff-host-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "runner-home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(join(project, "src"), { recursive: true });
  await exec("git", ["init", "-q", "-b", "main"], { cwd: project });
  await writeFile(join(project, "src", "app.ts"), "export const answer = 1;\n");
  await writeFile(join(project, "README.md"), "# Project\n");
  await writeFile(join(project, ".gitignore"), "build/\n");
  await exec("git", [...GIT_IDENTITY, "add", "-A"], { cwd: project });
  await exec("git", [...GIT_IDENTITY, "commit", "-q", "-m", "initial"], { cwd: project });
  // Uncommitted and untracked work, a secret file, a symbolic link, an ignored file, a nested repository.
  await writeFile(join(project, "src", "app.ts"), "export const answer = 42; // uncommitted\n");
  await writeFile(join(project, "notes.md"), "untracked notes\n");
  await writeFile(join(project, ".env"), "API_TOKEN=do-not-copy\n");
  await symlink("README.md", join(project, "link.md"));
  await mkdir(join(project, "build"));
  await writeFile(join(project, "build", "out.js"), "ignored\n");
  await mkdir(join(project, "vendor", "lib"), { recursive: true });
  await exec("git", ["init", "-q"], { cwd: join(project, "vendor", "lib") });
  await writeFile(join(project, "vendor", "lib", "inner.txt"), "nested\n");
  return { root, home, project };
}

async function listTree(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listTree(join(dir, entry.name), `${path}/`)));
    else out.push(path);
  }
  return out;
}

test("the files Git sees arrive in a new runner folder; secrets, ignored files and nested repositories do not", async (t) => {
  const { home, project } = await fixture(t);
  const { backend, uploads } = shellBackend(home);
  const logs: string[] = [];
  const service = createRunnerHandoffHostService(backend, { log: (line) => logs.push(line), isLocalTask: localTasks(project).isLocalTask });
  const result = await service.copyLocalProject({
    localWorkspacePath: project, sourceTaskId: TASK,
    runnerParentPath: "~/orvlet-runner",
    folderName: "project-abc12345",
  });
  const expected = await realpath(join(home, "orvlet-runner", "project-abc12345"));
  assert.equal(result.remotePath, expected);
  assert.deepEqual(await listTree(expected), [".gitignore", "link.md", "notes.md", "README.md", "src/app.ts"].sort((a, b) => a.localeCompare(b)));
  assert.equal(await readFile(join(expected, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted\n");
  assert.ok((await lstat(join(expected, "link.md"))).isSymbolicLink());
  assert.equal(await readlink(join(expected, "link.md")), "README.md");
  assert.equal(result.copiedFiles, 5);
  assert.deepEqual(result.skippedSecretFiles, [".env"]);
  assert.deepEqual(result.skippedNestedRepositories, ["vendor/lib/"]);
  assert.ok(result.archiveBytes > 0);
  // No .git folder, no macOS metadata files.
  await assert.rejects(stat(join(expected, ".git")));
  assert.ok(!(await listTree(expected)).some((path) => path.split("/").at(-1)!.startsWith("._")));
  // The archive was staged privately and removed.
  const staging = join(home, RUNNER_HANDOFF_STAGING_RELATIVE);
  assert.equal(uploads.length, 1);
  assert.ok(uploads[0]!.startsWith(`${await realpath(staging)}/`), uploads[0]);
  assert.equal((await stat(staging)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(staging), []);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0]!, /\.env|notes|app\.ts/u, "the log line carries counts only");
});

test("an existing runner folder is refused and left untouched; the option copies secret files", async (t) => {
  const { home, project } = await fixture(t);
  const { backend } = shellBackend(home);
  const service = createRunnerHandoffHostService(backend, localTasks(project));
  const existing = join(home, "runs", "project-abc12345");
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, "keep.txt"), "mine\n");
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "project-abc12345" }),
    { message: "The runner already has ~/runs/project-abc12345. Remove or rename it there, or choose another folder." },
  );
  assert.deepEqual(await readdir(existing), ["keep.txt"]);
  assert.deepEqual(await readdir(join(home, RUNNER_HANDOFF_STAGING_RELATIVE)), []);

  const absoluteParent = join(home, "absolute runs");
  const withSecrets = await service.copyLocalProject({
    localWorkspacePath: project, sourceTaskId: TASK,
    runnerParentPath: absoluteParent,
    folderName: "project-secrets",
    includeSecretFiles: true,
  });
  assert.equal(withSecrets.remotePath, join(await realpath(absoluteParent), "project-secrets"));
  assert.equal(await readFile(join(withSecrets.remotePath, ".env"), "utf8"), "API_TOKEN=do-not-copy\n");
  assert.deepEqual(withSecrets.skippedSecretFiles, []);
});

test("a folder that is not a Git repository and invalid requests run nothing on the runner", async (t) => {
  const { root, home, project } = await fixture(t);
  const { backend, commands } = shellBackend(home);
  const plain = join(root, "plain");
  const service = createRunnerHandoffHostService(backend, localTasks(project, plain));
  await mkdir(plain);
  await writeFile(join(plain, "a.txt"), "a\n");
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: plain, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "plain-1" }),
    { message: `${plain} is not a Git repository; moving a task to a runner copies the files Git sees.` },
  );
  await assert.rejects(service.copyLocalProject({ localWorkspacePath: "project", sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "p" }), /absolute path/u);
  await assert.rejects(service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "../escape" }), /folder name/u);
  await assert.rejects(service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/a/../b", folderName: "p" }), /'\.\.'/u);
  await assert.rejects(service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "runs", folderName: "p" }), /absolute path/u);
  assert.deepEqual(commands, [], "nothing ran on the runner");
});

test("a failed upload removes the partial archive and creates no folder", async (t) => {
  const { home, project } = await fixture(t);
  const { backend, uploads } = shellBackend(home, { failUpload: true });
  const service = createRunnerHandoffHostService(backend, localTasks(project));
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "project-up" }),
    /SFTP write failed/u,
  );
  assert.equal(uploads.length, 1);
  assert.deepEqual(await readdir(join(home, RUNNER_HANDOFF_STAGING_RELATIVE)), []);
  await assert.rejects(stat(join(home, "runs", "project-up")));
});

test("a task window's read-only lease never reaches the copy service", async () => {
  const { createTaskWindowReadOnlyLeaseChannelServer, TASK_WINDOW_READ_ONLY_LEASE_ERROR } = await import(
    "../packages/desktop/src/host/taskWindowReadOnlyLease.ts"
  );
  const { ServiceChannels } = await import("../packages/shared/src/channels.ts");
  const channels = new Map<string, { call(ctx: string, method: string, arg?: unknown): Promise<unknown> }>();
  const dispatched: string[] = [];
  const server = createTaskWindowReadOnlyLeaseChannelServer(
    { registerChannel: (name: string, channel: { call(ctx: string, method: string, arg?: unknown): Promise<unknown> }) => channels.set(name, channel) } as never,
    {},
  );
  server.registerChannel(ServiceChannels.RunnerHandoff, {
    call: (_ctx: string, method: string) => {
      dispatched.push(method);
      return Promise.resolve({});
    },
    listen: () => () => undefined,
  } as never);
  await assert.rejects(
    channels.get(ServiceChannels.RunnerHandoff)!.call("host", "copyLocalProject", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  assert.deepEqual(dispatched, []);
});

test("unpacking that fails on the runner removes the folder it created, so the same folder can be used again", async (t) => {
  const { home, project } = await fixture(t);
  const broken = createRunnerHandoffHostService(shellBackend(home, { corruptUpload: true }).backend, localTasks(project));
  await assert.rejects(
    broken.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "project-abc12345" }),
    /^Error: Could not unpack the project on the runner/u,
  );
  await assert.rejects(stat(join(home, "runs", "project-abc12345")), "no partial runner folder stays behind");
  assert.deepEqual(await readdir(join(home, "runs")), []);
  assert.deepEqual(await readdir(join(home, RUNNER_HANDOFF_STAGING_RELATIVE)), []);

  // A retry with the same folder is not refused as "already has".
  const service = createRunnerHandoffHostService(shellBackend(home).backend, localTasks(project));
  const result = await service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "project-abc12345" });
  assert.equal(await readFile(join(result.remotePath, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted\n");
});

test("the runner's tar extracts without restoring the Mac's owner and group", async (t) => {
  const { root, home, project } = await fixture(t);
  // A recording `tar` first on the runner's PATH, delegating to the real one.
  const bin = join(root, "runner-bin");
  const argsLog = join(root, "tar-args.log");
  await mkdir(bin);
  await writeFile(join(bin, "tar"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argsLog}'\nprintf '%s\\n' '--' >> '${argsLog}'\nexec /usr/bin/tar "$@"\n`);
  await chmod(join(bin, "tar"), 0o755);
  const service = createRunnerHandoffHostService(shellBackend(home, { pathPrefix: [bin] }).backend, localTasks(project));
  const result = await service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "project-owner" });
  assert.equal(await readFile(join(result.remotePath, "README.md"), "utf8"), "# Project\n");
  const calls = (await readFile(argsLog, "utf8")).split("--\n").filter(Boolean).map((call) => call.trim().split("\n"));
  const extract = calls.filter((args) => args.includes("-x"));
  assert.equal(extract.length, 1, JSON.stringify(calls));
  assert.ok(extract[0]!.includes("--no-same-owner"), `the runner's extraction keeps the SSH user's ownership: ${JSON.stringify(extract[0])}`);
});

test("only the project of a local task is copied; any other path runs nothing on the runner", async (t) => {
  const { root, home, project } = await fixture(t);
  const other = join(root, "other");
  await mkdir(other);
  await exec("git", ["init", "-q", "-b", "main"], { cwd: other });
  await writeFile(join(other, ".env"), "OTHER_SECRET=1\n");
  const { backend, commands, uploads } = shellBackend(home);
  const tasks = localTasks(project);
  const service = createRunnerHandoffHostService(backend, tasks);
  const refusal = { message: "Only the project of a local task can be copied to a runner." };
  // A Git repository with no local task of that id, even with the secret option.
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: other, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "other-1", includeSecretFiles: true }),
    refusal,
  );
  // Another task id in the right project.
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: project, sourceTaskId: "someone-else", runnerParentPath: "~/runs", folderName: "project-2" }),
    refusal,
  );
  // No task at all.
  await assert.rejects(
    service.copyLocalProject({ localWorkspacePath: project, runnerParentPath: "~/runs", folderName: "project-3" } as never),
    { message: "Choose the task to move." },
  );
  assert.deepEqual(tasks.asked, [
    { workspacePath: other, taskId: TASK },
    { workspacePath: project, taskId: "someone-else" },
  ]);
  assert.deepEqual(commands, [], "nothing ran on the runner");
  assert.deepEqual(uploads, []);
});

test("an attachment that is not the desktop window's own renderer is refused the copy", async () => {
  const host = await import("../packages/desktop/src/host/runnerHandoffHost.ts");
  const override = (host as { runnerHandoffChannelOverride?: (clientMode: string) => { copyLocalProject(request: unknown): Promise<unknown> } | undefined })
    .runnerHandoffChannelOverride;
  assert.equal(typeof override, "function", "the Host decides per attachment");
  assert.equal(override!("desktop-continuous"), undefined, "the window's renderer reaches the real service");
  const refused = override!("web-remote-replayable");
  assert.ok(refused);
  await assert.rejects(refused.copyLocalProject({}), { message: "Moving a task to a runner is available in the desktop app only." });
});

test("the Host's local task check accepts only a local task of exactly that project in its own index", async () => {
  const { createLocalTaskCheck } = await import("../packages/desktop/src/host/runnerHandoffHost.ts");
  const asked: unknown[] = [];
  const index = new Map<string, { taskId: string; workspacePath: string; workspaceIdentity?: string }>([
    ["/Users/me/app\u0000local-1", { taskId: "local-1", workspacePath: "/Users/me/app" }],
    // A local task whose stored identity is its path is still local (`workspaceIdentity?.trim() || workspacePath`).
    ["/Users/me/app\u0000local-2", { taskId: "local-2", workspacePath: "/Users/me/app", workspaceIdentity: " /Users/me/app " }],
    // A remote task of the same path is never local, even if an index answered it by path.
    ["/Users/me/app\u0000remote-1", { taskId: "remote-1", workspacePath: "/Users/me/app", workspaceIdentity: "remote:ssh:build.example:22:dev:/Users/me/app" }],
    // An answer for another project or task id never counts.
    ["/Users/me/other\u0000local-3", { taskId: "local-3", workspacePath: "/Users/me/elsewhere" }],
    ["/Users/me/app\u0000alias", { taskId: "local-1", workspacePath: "/Users/me/app" }],
  ]);
  const taskService = {
    getTaskMeta: async (params: { workspacePath: string; taskId: string; workspaceIdentity?: string }) => {
      asked.push(params);
      if (params.taskId === "boom") throw new Error("index closed");
      return (index.get(`${params.workspacePath}\u0000${params.taskId}`) ?? null) as never;
    },
  };
  const check = createLocalTaskCheck(() => taskService);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "local-1" }), true);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "local-2" }), true);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "remote-1" }), false);
  assert.equal(await check({ workspacePath: "/Users/me/other", taskId: "local-3" }), false);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "alias" }), false);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "missing" }), false);
  assert.equal(await check({ workspacePath: "/Users/me/app", taskId: "boom" }), false);
  assert.ok(asked.every((params) => !("workspaceIdentity" in (params as object))), "the index is asked by project path alone");
  assert.equal(await createLocalTaskCheck(() => undefined)({ workspacePath: "/Users/me/app", taskId: "local-1" }), false, "no task index, no copy");
});
