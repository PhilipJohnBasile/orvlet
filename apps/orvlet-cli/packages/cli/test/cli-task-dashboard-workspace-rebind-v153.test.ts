// specs/cli-task-commands.md: task opening rebuilds the CLI owner at the task's local directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import { createSessionId } from "@orvlet/contracts";
import { getSessionDbPath } from "../../bootstrap/src/app/session-store.ts";
import { projectIdFromDirectory } from "../../bootstrap/src/app/paths.ts";
import { createTuiSubmitPrompt } from "../src/tui-prompt-handler.ts";
import type { RunDependencies } from "../src/cli-types.ts";

async function saveTask(store: ReturnType<typeof openStartupSqliteSessionStore>, directory: string, title: string) {
  const id = createSessionId();
  await store.createSession({
    id,
    projectID: projectIdFromDirectory(directory),
    slug: `task-${id.slice(-8)}`,
    directory,
    path: directory,
    title,
    version: "test",
    time: { created: Date.now(), updated: Date.now() },
  });
  return id;
}

function git(directory: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: directory, stdio: "ignore" });
}

function appDependencies(input: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  created: Array<{ sessionId: string; workingDirectory: string }>;
  dotenvDirectories: string[];
  persistedDirectories: string[];
  closed: string[];
}): RunDependencies {
  let generated = 0;
  return {
    cwd: () => input.cwd,
    env: input.env,
    loadDotenv: (options) => {
      input.dotenvDirectories.push(options?.cwd ?? "");
      return { keys: [], loaded: false };
    },
    startProcessProviderRegistryRuntime: async () => ({
      dispose: async () => undefined,
      runtime: { registryService: {}, close: async () => undefined },
    }),
    createOrvletApp: async (options) => {
      const workingDirectory = options?.runtimeConfig?.workingDirectory ?? input.cwd;
      const sessionId = options?.sessionId ? String(options.sessionId) : `new-task-${++generated}`;
      input.created.push({ sessionId, workingDirectory });
      return {
        sessionId,
        traceId: `trace-${sessionId}`,
        getMode: () => "build",
        runtime: {
          getSessionId: () => sessionId,
          ensureSessionPersistedForExternalActivity: async () => {
            input.persistedDirectories.push(workingDirectory);
          },
        },
        setCustomSessionTitle: async () => undefined,
        resume: async () => ({
          appliedMessageCount: 0,
          directory: workingDirectory,
          interruptedToolCount: 0,
          messageCount: 0,
          partCount: 0,
        }),
        loadSessionTranscript: async () => [],
        submitPrompt: async () => { throw new Error("Unexpected model prompt"); },
        close: async () => { input.closed.push(sessionId); },
      } as never;
    },
  } as unknown as RunDependencies;
}

test("opening a worktree task rebinds the app and subsequent tasks to its recorded directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-task-dashboard-rebind-v153-"));
  const cwd = join(root, "parent");
  const repo = join(root, "repo");
  const worktree = join(root, "worktrees", "task-a");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(repo, { recursive: true }),
    mkdir(dirname(worktree), { recursive: true }),
  ]);
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "Orvlet Test");
  git(repo, "config", "user.email", "orvlet-test@example.invalid");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "fixture");
  git(repo, "worktree", "add", "--quiet", "-b", "orvlet/task-a", worktree, "HEAD");
  assert.equal(execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: worktree, encoding: "utf8" }).trim(), "true");

  const env = { ORVLET_STORAGE_DIR: join(root, "storage") };
  const dbPath = getSessionDbPath(createConfig({ env }));
  await mkdir(dirname(dbPath), { recursive: true });
  const store = openStartupSqliteSessionStore({ dbPath });
  const worktreeTask = await saveTask(store, worktree, "Worktree task");
  const created: Array<{ sessionId: string; workingDirectory: string }> = [];
  const dotenvDirectories: string[] = [];
  const persistedDirectories: string[] = [];
  const closed: string[] = [];
  const submit = createTuiSubmitPrompt(
    appDependencies({ cwd, env, created, dotenvDirectories, persistedDirectories, closed }),
    { current: "build" },
    "test",
  );

  try {
    const opened = await submit(`/tasks open ${worktreeTask}`, {} as never);
    assert.equal(opened.sessionId, worktreeTask);
    assert.equal(opened.resetSessionProjection, true);
    assert.deepEqual(created.map((app) => app.workingDirectory), [worktree]);
    assert.deepEqual(dotenvDirectories, [worktree]);
    assert.equal((await store.getSession(worktreeTask as never))?.directory, worktree);
    const listed = await submit("/tasks", {} as never);
    assert.equal(listed.selection?.items[0]?.id, worktreeTask);

    const started = await submit("/tasks new Follow-up in worktree", {} as never);
    assert.equal(started.resetSessionProjection, true);
    assert.deepEqual(created.map((app) => app.workingDirectory), [worktree, worktree]);
    assert.deepEqual(persistedDirectories, [worktree]);
    assert.deepEqual(closed, [worktreeTask]);
  } finally {
    await submit.close?.();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable worktree leaves the current app owner open", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-task-dashboard-missing-v153-"));
  const cwd = join(root, "parent");
  const missingWorktree = join(root, "repo", "worktrees", "removed-task");
  await mkdir(cwd, { recursive: true });

  const env = { ORVLET_STORAGE_DIR: join(root, "storage") };
  const dbPath = getSessionDbPath(createConfig({ env }));
  await mkdir(dirname(dbPath), { recursive: true });
  const store = openStartupSqliteSessionStore({ dbPath });
  const missingTask = await saveTask(store, missingWorktree, "Removed worktree task");
  const created: Array<{ sessionId: string; workingDirectory: string }> = [];
  const dotenvDirectories: string[] = [];
  const persistedDirectories: string[] = [];
  const closed: string[] = [];
  const submit = createTuiSubmitPrompt(
    appDependencies({ cwd, env, created, dotenvDirectories, persistedDirectories, closed }),
    { current: "build" },
    "test",
  );

  try {
    const current = await submit("/tasks new Current task", {} as never);
    assert.equal(current.sessionId, "new-task-1");
    await assert.rejects(submit(`/tasks open ${missingTask}`, {} as never), /task workspace.*directory/iu);
    assert.equal(submit.getMainSessionId?.(), "new-task-1");
    assert.deepEqual(created.map((app) => app.workingDirectory), [cwd]);
    assert.deepEqual(closed, []);
    assert.deepEqual(dotenvDirectories, [cwd]);
  } finally {
    await submit.close?.();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
