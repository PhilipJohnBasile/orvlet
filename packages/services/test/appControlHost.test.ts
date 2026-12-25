// Run with: pnpm exec tsx --test packages/services/test/appControlHost.test.ts
// Host side of the app control tools (specs/app-control-tools.md): ownership by workspace key, task
// operations through the Host's own task service, commands only on the own workspace channel, and
// window answers matched by command id and workspace key.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getOrvletAgentAvailableModes,
  type OrvletTaskMeta,
  type OrvletWorkspaceAppControlCommand,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import {
  createAppControlHost,
  resolveWorkspaceFilePath,
  type AppControlTaskService,
} from "../src/session/appControlHost.js";
import { providerAuthWorkspaceMatches } from "../src/model-provider/providerRequestAuth.js";
import {
  handleAddProjectFolder,
  handleCleanWorktrees,
  handleCreateBranch,
  handleStorageUsage,
} from "../src/session/appControlHostHelpers.js";
import { createProjectFoldersSettingsAccess } from "../src/system/projectFoldersSettings.js";

const LOCAL = "/Users/me/projects/orvlet";
const REMOTE_ID = "remote:ssh:build-host:/Users/me/projects/orvlet";
const local: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceKey: LOCAL };
const remote: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, workspaceKey: REMOTE_ID };

function meta(taskId: string, extra: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return { taskId, title: `Task ${taskId}`, workspacePath: LOCAL, updatedAt: 1, ...extra } as OrvletTaskMeta;
}

function fakeTasks(seed: { open?: OrvletTaskMeta[]; pinned?: OrvletTaskMeta[]; archived?: OrvletTaskMeta[] }) {
  const calls: Array<[string, unknown]> = [];
  const service: AppControlTaskService = {
    async listTasks(params) {
      calls.push(["listTasks", params]);
      return seed.open ?? [];
    },
    async listPinnedTasks(params) {
      calls.push(["listPinnedTasks", params]);
      return seed.pinned ?? [];
    },
    async listArchivedTasks(params) {
      calls.push(["listArchivedTasks", params]);
      return seed.archived ?? [];
    },
    async createTask(params) {
      calls.push(["createTask", params]);
      return { ...meta("new_task"), title: "" } as never;
    },
    async renameTask(params) {
      calls.push(["renameTask", params]);
      return meta(params.taskId, { title: params.title });
    },
    async setTaskTags(params) {
      calls.push(["setTaskTags", params]);
      return meta(params.taskId, { tags: params.tags.length > 0 ? params.tags : undefined });
    },
    async setTaskPinned(params) {
      calls.push(["setTaskPinned", params]);
      return meta(params.taskId);
    },
    async archiveTask(params) {
      calls.push(["archiveTask", params]);
      return meta(params.taskId);
    },
    async unarchiveTask(params) {
      calls.push(["unarchiveTask", params]);
      return meta(params.taskId);
    },
    async sendPrompt(params) {
      calls.push(["sendPrompt", params]);
    },
    async getCrossSessionMessagePolicy(params) {
      calls.push(["getCrossSessionMessagePolicy", params]);
      return "hold";
    },
    async setCrossSessionMessagePolicy(params) {
      calls.push(["setCrossSessionMessagePolicy", params]);
    },
    async listPendingCrossSessionMessages(params) {
      calls.push(["listPendingCrossSessionMessages", params]);
      return [];
    },
    async deliverCrossSessionMessage(params) {
      calls.push(["deliverCrossSessionMessage", params]);
      return "held";
    },
    async resolvePendingCrossSessionMessage(params) {
      calls.push(["resolvePendingCrossSessionMessage", params]);
      return "accepted";
    },
    async waitForCrossSessionTaskIdle(params) {
      calls.push(["waitForCrossSessionTaskIdle", params]);
      return "idle";
    },
    async deleteTask(params) {
      calls.push(["deleteTask", params]);
    },
  };
  return { service, calls };
}

function host(
  tasks: AppControlTaskService,
  answer?: (event: OrvletWorkspaceAppControlCommand, complete: (result: unknown) => boolean) => void,
) {
  const events: OrvletWorkspaceAppControlCommand[] = [];
  let complete: (result: unknown) => boolean = () => false;
  const appControl = createAppControlHost({
    tasks: () => tasks,
    emit: (event) => {
      events.push(event);
      queueMicrotask(() => answer?.(event, complete));
    },
    answerTimeoutMs: 50,
  });
  complete = (result) => appControl.completeCommand(result);
  return { appControl, events };
}

test("the agent service accepts only the runtime's own workspace binding", () => {
  assert.equal(providerAuthWorkspaceMatches(local, { workspacePath: LOCAL }), true);
  // A remote identity with the same path is another workspace.
  assert.equal(providerAuthWorkspaceMatches(remote, { workspacePath: LOCAL }), false);
  assert.equal(providerAuthWorkspaceMatches(local, { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID }), false);
  assert.equal(providerAuthWorkspaceMatches({ workspacePath: "/other", workspaceKey: "/other" }, { workspacePath: LOCAL }), false);
});

test("listing uses this workspace only, marks pinned, archived and the asking task", async () => {
  const { service, calls } = fakeTasks({
    open: [meta("a", { updatedAt: 5 }), meta("x", { workspaceIdentity: REMOTE_ID, updatedAt: 9 })],
    pinned: [meta("p", { updatedAt: 3 })],
    archived: [meta("z", { updatedAt: 1 })],
  });
  const { appControl } = host(service);
  const result = await appControl.handle({
    workspace: local,
    sessionId: "a",
    operation: { kind: "list_tasks", includeArchived: true },
  });
  assert.equal(result.ok, true);
  const tasks = (result as { tasks: Array<{ taskId: string; pinned: boolean; archived: boolean; current: boolean }> }).tasks;
  assert.deepEqual(
    tasks.map((task) => [task.taskId, task.pinned, task.archived, task.current]),
    [
      ["a", false, false, true],
      ["p", true, false, false],
      ["z", false, true, false],
    ],
    "a same-path task of a remote identity is not listed",
  );
  assert.deepEqual(calls[0], ["listTasks", { workspacePath: LOCAL }]);
});

test("tasks of other workspaces cannot be opened or changed", async () => {
  const { service, calls } = fakeTasks({ open: [meta("mine")] });
  const { appControl, events } = host(service);
  for (const operation of [
    { kind: "open_task" as const, taskId: "someone-elses" },
    { kind: "update_task" as const, taskId: "someone-elses", archived: true },
  ]) {
    const result = await appControl.handle({ workspace: local, sessionId: "mine", operation });
    assert.deepEqual(result.ok, false);
    assert.equal((result as { code: string }).code, "not_found");
  }
  assert.equal(events.length, 0);
  assert.ok(!calls.some(([name]) => name === "archiveTask"));
});

test("create, rename, pin and archive go through the Host's task service; a new task is never Full access", async () => {
  const { service, calls } = fakeTasks({ open: [meta("t1")] });
  const { appControl, events } = host(service, (event, complete) =>
    complete({ commandId: event.commandId, workspacePath: LOCAL, ok: true, message: "Opened the task." }),
  );
  const created = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "create_task", title: "Docs", open: true },
  });
  assert.equal(created.ok, true);
  assert.match((created as { message: string }).message, /Created the task "Docs" in orvlet .*open in the window/u);
  assert.deepEqual(calls.find(([name]) => name === "createTask")?.[1], { workspacePath: LOCAL, mode: "build", parentTaskId: "t1" });
  // "build" is the mode the composer shows as Ask before changes, never Edit automatically.
  assert.equal(getOrvletAgentAvailableModes().find((entry) => entry.id === "build")?.name, "Ask before changes");
  assert.deepEqual(events.map((event) => event.command), [{ kind: "open_task", taskId: "new_task" }]);

  const updated = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "update_task", taskId: "t1", title: "Renamed", pinned: true, archived: true },
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(
    calls.filter(([name]) => ["renameTask", "setTaskPinned", "archiveTask"].includes(name)).map(([name]) => name),
    // The first rename titles the created task.
    ["renameTask", "renameTask", "setTaskPinned", "archiveTask"],
  );
});

test("update_task replaces tags and reads them back; an empty list clears them", async () => {
  const { service, calls } = fakeTasks({ open: [meta("t1", { tags: ["inbox"] })] });
  const { appControl } = host(service);
  const updated = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "update_task", taskId: "t1", tags: ["release", "now"] },
  });
  assert.equal(updated.ok, true);
  assert.equal(calls.filter(([name]) => name === "setTaskTags").length, 1);
  assert.match(String((updated as { message?: string }).message), /tags set to release, now/);
  assert.deepEqual((updated as { task?: { tags?: string[] } }).task?.tags, ["release", "now"]);
  const cleared = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "update_task", taskId: "t1", tags: [] },
  });
  assert.equal(cleared.ok, true);
  assert.match(String((cleared as { message?: string }).message), /tags cleared/);
  assert.equal("tags" in ((cleared as { task?: Record<string, unknown> }).task ?? {}), false, "a tag-free task says nothing");
});

test("view and settings commands go to this workspace's channel and wait for its window", async () => {
  const { service } = fakeTasks({});
  const { appControl, events } = host(service, (event, complete) => {
    // Another workspace's window answering the same id is ignored.
    assert.equal(complete({ commandId: event.commandId, workspacePath: "/other", ok: true, message: "x" }), false);
    assert.equal(
      complete({ commandId: event.commandId, workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, ok: true, message: "x" }),
      false,
    );
    assert.equal(
      complete({ commandId: event.commandId, workspacePath: LOCAL, ok: true, message: "Changed theme to dark.", settings: { theme: "dark" } }),
      true,
    );
  });
  const result = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "change_setting", key: "Theme", value: "dark" },
  });
  assert.deepEqual(result, { ok: true, message: "Changed theme to dark.", settings: { theme: "dark" } });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "workspace_app_control_command");
  assert.equal(events[0]?.workspacePath, LOCAL);
  assert.equal(events[0]?.workspaceIdentity, undefined);
  assert.deepEqual(events[0]?.command, { kind: "change_setting", key: "theme", value: "dark" });
});

test("a draft report is relayed to the owning window and the response does not echo its text", async () => {
  const { service } = fakeTasks({});
  const { appControl, events } = host(service, (event, complete) =>
    complete({ commandId: event.commandId, workspacePath: LOCAL, ok: true, message: "Opened a feedback report preview for review." }),
  );
  const report = { title: "Tool failed", body: "Failure with sk-proj-abcdefghijklmnopqrstuvwxyz012345." };
  const result = await appControl.handle({
    workspace: local,
    sessionId: "t1",
    operation: { kind: "draft_feedback_report", ...report },
  });
  assert.deepEqual(result, { ok: true, message: "Opened a feedback report preview for review." });
  assert.equal(JSON.stringify(result).includes("sk-proj"), false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.command, { kind: "draft_feedback_report", ...report });
});

test("a remote workspace's command carries its identity", async () => {
  const { service } = fakeTasks({});
  const { appControl, events } = host(service, (event, complete) =>
    complete({ commandId: event.commandId, workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, ok: true, message: "ok" }),
  );
  const result = await appControl.handle({ workspace: remote, sessionId: "t", operation: { kind: "show_pane", pane: "diff" } });
  assert.equal(result.ok, true);
  assert.equal(events[0]?.workspaceIdentity, REMOTE_ID);
});

test("cross-session messaging routes explicit independent task ids through this workspace's service", async () => {
  const { service, calls } = fakeTasks({ open: [meta("sender"), meta("target")] });
  const { appControl } = host(service);
  const result = await appControl.handle({
    workspace: local,
    sessionId: "sender",
    operation: { kind: "message_task", taskId: "target", messageId: "call_send_1", message: "Please review the patch." },
  });

  assert.deepEqual(result, {
    ok: true,
    messageId: "call_send_1",
    message: "The message was held for approval by task target.",
  });
  const delivered = calls.find(([name]) => name === "deliverCrossSessionMessage")?.[1] as Record<string, unknown>;
  assert.deepEqual(
    { ...delivered, createdAt: undefined },
    {
      fromTaskId: "sender",
      fromTaskTitle: "Task sender",
      toTaskId: "target",
      workspacePath: LOCAL,
      messageId: "call_send_1",
      content: "Please review the patch.",
      createdAt: undefined,
    },
  );
  assert.equal(typeof delivered.createdAt, "number");
  assert.ok(!calls.some(([name]) => name === "sendPrompt"), "the Host leaves policy and admission to the owning task service");
});

test("cross-session routes preserve remote identity and exact remote session attachment", async () => {
  const { service, calls } = fakeTasks({
    open: [meta("remote-sender", { workspaceIdentity: REMOTE_ID }), meta("remote-target", { workspaceIdentity: REMOTE_ID }), meta("local-lookalike")],
  });
  const { appControl } = host(service);
  const result = await appControl.handle({
    workspace: { ...remote, remoteSessionId: "remote-session-4" },
    sessionId: "remote-sender",
    operation: { kind: "message_task", taskId: "remote-target", messageId: "call_remote_1", message: "Stay on this remote route." },
  });

  assert.equal(result.ok, true);
  const delivered = calls.find(([name]) => name === "deliverCrossSessionMessage")?.[1] as Record<string, unknown>;
  assert.equal(delivered.workspaceIdentity, REMOTE_ID);
  assert.equal(delivered.remoteSessionId, "remote-session-4");
  assert.equal(delivered.toTaskId, "remote-target");
  assert.ok(!calls.some(([name]) => name === "sendPrompt"), "the same filesystem path does not create a local fallback");
});

test("the idle operation waits through the task service and caps the requested wait", async () => {
  const { service, calls } = fakeTasks({ open: [meta("sender"), meta("target")] });
  const { appControl } = host(service);
  const result = await appControl.handle({
    workspace: local,
    sessionId: "sender",
    operation: { kind: "wait_task_idle", taskId: "target", timeoutMs: 90_000 },
  });

  assert.deepEqual(result, {
    ok: true,
    taskIdle: true,
    message: "Task target reached an idle input boundary.",
  });
  assert.deepEqual(calls.find(([name]) => name === "waitForCrossSessionTaskIdle")?.[1], {
    taskId: "target",
    workspacePath: LOCAL,
    timeoutMs: 20_000,
  });
});

test("security settings are refused by the Host too, and nothing is relayed", async () => {
  const { service } = fakeTasks({});
  const { appControl, events } = host(service);
  const result = await appControl.handle({
    workspace: local,
    sessionId: "t",
    operation: { kind: "change_setting", key: "permission_mode", value: "yolo" },
  });
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, "refused");
  assert.equal(events.length, 0);
});

test("without an answer from the window the tool says it was not applied", async () => {
  const { service } = fakeTasks({});
  const { appControl } = host(service);
  const result = await appControl.handle({ workspace: local, sessionId: "t", operation: { kind: "show_pane", pane: "terminal" } });
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, "not_applied");
  assert.match((result as { message: string }).message, /Open this task's project in its window/u);
  // A late answer is ignored.
  assert.equal(appControl.completeCommand({ commandId: "late", workspacePath: LOCAL, ok: true, message: "x" }), false);
});

test("file paths must stay inside the project", async () => {
  assert.equal(resolveWorkspaceFilePath(LOCAL, "src/a.ts"), `${LOCAL}/src/a.ts`);
  assert.equal(resolveWorkspaceFilePath(LOCAL, `${LOCAL}/src/../b.ts`), `${LOCAL}/b.ts`);
  assert.equal(resolveWorkspaceFilePath(LOCAL, "../secrets/.env"), null);
  assert.equal(resolveWorkspaceFilePath(LOCAL, "/etc/passwd"), null);
  assert.equal(resolveWorkspaceFilePath(LOCAL, `${LOCAL}-evil/x`), null);
  assert.equal(resolveWorkspaceFilePath(LOCAL, "."), null);
  const { service } = fakeTasks({});
  const { appControl, events } = host(service);
  const refused = await appControl.handle({
    workspace: local,
    sessionId: "t",
    operation: { kind: "open_file", path: "../../.ssh/id_rsa" },
  });
  assert.equal((refused as { code: string }).code, "refused");
  assert.equal(events.length, 0);
});

// ── Host helpers (specs/app-control-tools.md, "Host helpers") ──

async function tempProject(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-app-control-")));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const refOf = (root: string): OrvletWorkspaceRef => ({ workspacePath: root, workspaceKey: root });

test("open in editor and reveal relay only existing paths inside the project, and report the window's real answer", async () => {
  const project = await tempProject();
  try {
    await mkdir(join(project.root, "src"));
    await writeFile(join(project.root, "src", "a.ts"), "x\n");
    const { service } = fakeTasks({});
    const answers: Array<{ ok: boolean; message: string }> = [
      { ok: true, message: "Opened src/a.ts in Zed." },
      { ok: false, message: "Zed did not open it: not found" },
      { ok: true, message: "Showed it in Finder." },
    ];
    const { appControl, events } = host(service, (event, complete) =>
      complete({ commandId: event.commandId, workspacePath: project.root, ...answers.shift()! }),
    );
    const workspace = refOf(project.root);
    const opened = await appControl.handle({ workspace, sessionId: "t", operation: { kind: "open_in_editor", path: "src/a.ts", editor: "zed" } });
    assert.deepEqual(opened, { ok: true, message: "Opened src/a.ts in Zed." });
    assert.deepEqual(events[0]?.command, { kind: "open_in_editor", path: `${project.root}/src/a.ts`, editor: "zed" });
    // The window said it failed: no success is reported.
    const failed = await appControl.handle({ workspace, sessionId: "t", operation: { kind: "open_in_editor" } });
    assert.equal(failed.ok, false);
    assert.match((failed as { message: string }).message, /did not open it/u);
    assert.deepEqual(events[1]?.command, { kind: "open_in_editor", path: project.root });
    const revealed = await appControl.handle({ workspace, sessionId: "t", operation: { kind: "reveal_path", path: "src" } });
    assert.deepEqual(revealed, { ok: true, message: "Showed it in Finder." });
    assert.deepEqual(events[2]?.command, { kind: "reveal_path", path: `${project.root}/src` });

    const missing = await appControl.handle({ workspace, sessionId: "t", operation: { kind: "reveal_path", path: "nope.txt" } });
    assert.equal((missing as { code: string }).code, "not_found");
    const outside = await appControl.handle({ workspace, sessionId: "t", operation: { kind: "open_in_editor", path: "../elsewhere" } });
    assert.equal((outside as { code: string }).code, "refused");
    assert.equal(events.length, 3, "nothing is relayed for a missing or outside path");
  } finally {
    await project.cleanup();
  }
});

test("install_mcp_preset relays only the preset name and reports the window's answer", async () => {
  const project = await tempProject();
  try {
    const { service } = fakeTasks({});
    const { appControl, events } = host(service, (event, complete) =>
      complete({ commandId: event.commandId, workspacePath: project.root, ok: true, message: "Opened the form." }),
    );
    const result = await appControl.handle({ workspace: refOf(project.root), sessionId: "t", operation: { kind: "install_mcp_preset", name: "github" } });
    assert.deepEqual(result, { ok: true, message: "Opened the form." });
    assert.deepEqual(events[0]?.command, { kind: "install_mcp_preset", name: "github" });
  } finally {
    await project.cleanup();
  }
});

test("without a window answer, open in editor is reported as not applied", async () => {
  const project = await tempProject();
  try {
    const { service } = fakeTasks({});
    const { appControl } = host(service);
    const result = await appControl.handle({ workspace: refOf(project.root), sessionId: "t", operation: { kind: "open_in_editor" } });
    assert.equal(result.ok, false);
    assert.equal((result as { code: string }).code, "not_applied");
  } finally {
    await project.cleanup();
  }
});

test("storage usage scans the real Orvlet data folder by category", async () => {
  const home = await tempProject();
  try {
    await mkdir(join(home.root, ".orvlet", "logs"), { recursive: true });
    await writeFile(join(home.root, ".orvlet", "logs", "orvlet.log"), "x".repeat(4096));
    const result = await handleStorageUsage({ homeDir: home.root, dataBaseDir: home.root });
    assert.equal(result.ok, true, (result as { message: string }).message);
    const storage = (result as { storage: Record<string, string | number> }).storage;
    assert.equal(storage["home.path"], join(home.root, ".orvlet"));
    assert.equal(storage["home.logs"], "4.0 KB");
    assert.match((result as { message: string }).message, /logs: 4\.0 KB/u);

    const empty = await tempProject();
    try {
      const none = await handleStorageUsage({ homeDir: empty.root, dataBaseDir: empty.root });
      // A missing data folder is scanned as empty, never invented.
      assert.equal(none.ok, true);
      assert.equal((none as { storage: Record<string, string | number> }).storage["home.total"], "0 B");
    } finally {
      await empty.cleanup();
    }
  } finally {
    await home.cleanup();
  }
});

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
}

test("clean worktrees lists stale records on a dry run and prunes only records on a real run", async () => {
  const project = await tempProject();
  const other = await tempProject();
  try {
    gitIn(project.root, "init", "-q", "-b", "main");
    gitIn(project.root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init");
    const gone = join(other.root, "gone");
    const kept = join(other.root, "kept");
    gitIn(project.root, "worktree", "add", "-q", "-b", "feature-gone", gone);
    gitIn(project.root, "worktree", "add", "-q", "-b", "feature-kept", kept);
    await rm(gone, { recursive: true, force: true });

    const dry = await handleCleanWorktrees(project.root, { dryRun: true });
    assert.equal(dry.ok, true, (dry as { message: string }).message);
    assert.match((dry as { message: string }).message, /Dry run: pruning would remove 1 stale record/u);
    assert.match((dry as { message: string }).message, /Nothing was changed/u);
    assert.match(gitIn(project.root, "worktree", "list", "--porcelain"), /prunable/u, "the dry run changed nothing");

    const pruned = await handleCleanWorktrees(project.root, { dryRun: false });
    assert.equal(pruned.ok, true, (pruned as { message: string }).message);
    assert.match((pruned as { message: string }).message, /Pruned 1 stale worktree record/u);
    const list = gitIn(project.root, "worktree", "list", "--porcelain");
    assert.doesNotMatch(list, /prunable/u);
    assert.match(list, /feature-kept/u, "the live worktree stays");
    assert.match(gitIn(project.root, "branch", "--list", "feature-gone"), /feature-gone/u, "no branch is deleted");
    assert.deepEqual((pruned as { worktrees: Array<{ path: string }> }).worktrees.map((w) => w.path), [kept]);

    const nothing = await handleCleanWorktrees(project.root, { dryRun: false });
    assert.match((nothing as { message: string }).message, /No stale worktree records to prune/u);

    const notRepo = await handleCleanWorktrees(other.root, { dryRun: true });
    assert.equal(notRepo.ok, false);
    assert.match((notRepo as { message: string }).message, /not a Git repository/u);
  } finally {
    await project.cleanup();
    await other.cleanup();
  }
});

test("the Host runs storage usage and worktree cleanup for the task's own workspace", async () => {
  const { service } = fakeTasks({});
  const seen: Array<[string, unknown]> = [];
  const appControl = createAppControlHost({
    tasks: () => service,
    emit: () => undefined,
    storageUsage: async () => ({ ok: true, message: "scanned", storage: {} }),
    cleanWorktrees: async (path, options) => {
      seen.push([path, options]);
      return { ok: true, message: "listed", worktrees: [] };
    },
  });
  assert.equal((await appControl.handle({ workspace: local, sessionId: "t", operation: { kind: "storage_usage" } })).ok, true);
  await appControl.handle({ workspace: local, sessionId: "t", operation: { kind: "clean_worktrees", dryRun: true, olderThanDays: 3 } });
  assert.deepEqual(seen, [[LOCAL, { dryRun: true, olderThanDays: 3 }]]);
});

// ── Folders and branches (specs/app-control-tools.md) ──

test("adding a project folder goes through the real settings writer and its folder rules", async () => {
  const base = await tempProject();
  try {
    const home = join(base.root, "home");
    const project = join(home, "code", "app");
    const shared = join(home, "code", "shared");
    await mkdir(project, { recursive: true });
    await mkdir(shared, { recursive: true });
    await mkdir(join(project, "inner"), { recursive: true });
    const settingsPath = join(home, ".orvlet", "cli", "project-folders.json");
    const access = createProjectFoldersSettingsAccess({ settingsPath, homeDir: home });
    const workspace = { workspacePath: project };

    const added = await handleAddProjectFolder(workspace, shared, { access });
    assert.equal(added.ok, true, (added as { message: string }).message);
    assert.match((added as { message: string }).message, /Added .*shared to this project's folders/u);
    assert.deepEqual((await access.get(workspace)).folders.map((folder) => folder.path), [shared]);
    const stored = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(stored.projects[project].folders, [shared]);

    const again = await handleAddProjectFolder(workspace, shared, { access });
    assert.match((again as { message: string }).message, /already one of this project's folders/u);

    for (const [folder, reason] of [
      [home, /home/iu],
      [join(project, "inner"), /inside|part of/iu],
      [join(home, "missing"), /exist/iu],
      ["relative/folder", /absolute/iu],
    ] as const) {
      const refused = await handleAddProjectFolder(workspace, folder, { access });
      assert.equal(refused.ok, false, folder);
      assert.match((refused as { message: string }).message, reason, folder);
    }
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), stored, "refusals wrote nothing");

    // A remote identity with the same path is another project: its list is separate.
    await handleAddProjectFolder({ workspacePath: project, workspaceIdentity: REMOTE_ID }, shared, { access });
    const both = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(Object.keys(both.projects).sort(), [project, REMOTE_ID].sort());
  } finally {
    await base.cleanup();
  }
});

test("creating a branch validates the name, refuses duplicates and checks it out on a real repository", async () => {
  const project = await tempProject();
  const other = await tempProject();
  try {
    gitIn(project.root, "init", "-q", "-b", "main");
    gitIn(project.root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init");
    await writeFile(join(project.root, "draft.txt"), "uncommitted\n");

    const created = await handleCreateBranch(project.root, { name: "fix/login-timeout", switch: true });
    assert.equal(created.ok, true, (created as { message: string }).message);
    assert.match((created as { message: string }).message, /Created the branch fix\/login-timeout from main and switched to it/u);
    assert.equal(gitIn(project.root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "fix/login-timeout");
    assert.equal(await readFile(join(project.root, "draft.txt"), "utf8"), "uncommitted\n", "uncommitted changes stay");

    const onlyCreate = await handleCreateBranch(project.root, { name: "later", switch: false });
    assert.equal(onlyCreate.ok, true);
    assert.equal(gitIn(project.root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "fix/login-timeout");
    assert.match(gitIn(project.root, "branch", "--list", "later"), /later/u);

    for (const [name, reason] of [
      ["fix/login-timeout", /already exists/u],
      ["bad..name", /not a valid branch name/u],
      ["-delete", /not a valid branch name/u],
      ["with space", /not a valid branch name/u],
    ] as const) {
      const refused = await handleCreateBranch(project.root, { name, switch: true });
      assert.equal(refused.ok, false, name);
      assert.match((refused as { message: string }).message, reason, name);
    }
    assert.equal(gitIn(project.root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "fix/login-timeout");

    const notRepo = await handleCreateBranch(other.root, { name: "x", switch: true });
    assert.equal(notRepo.ok, false);
    assert.match((notRepo as { message: string }).message, /not a Git repository/u);
  } finally {
    await project.cleanup();
    await other.cleanup();
  }
});

test("the Host adds folders and creates branches for the task's own workspace only", async () => {
  const { service } = fakeTasks({});
  const seen: unknown[] = [];
  const appControl = createAppControlHost({
    tasks: () => service,
    emit: () => undefined,
    addProjectFolder: async (workspace, path) => {
      seen.push(["folder", workspace, path]);
      return { ok: true, message: "added" };
    },
    createBranch: async (path, options) => {
      seen.push(["branch", path, options]);
      return { ok: true, message: "created" };
    },
  });
  await appControl.handle({ workspace: remote, sessionId: "t", operation: { kind: "add_project_folder", path: "/srv/lib" } });
  await appControl.handle({ workspace: local, sessionId: "t", operation: { kind: "create_branch", name: "b", switch: false } });
  assert.deepEqual(seen, [
    ["folder", { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID }, "/srv/lib"],
    ["branch", LOCAL, { name: "b", switch: false }],
  ]);
});

test("caller abort reaches the existing cross-session waiter without target mutation or window commands", async () => {
  const { service, calls } = fakeTasks({ open: [meta("sender"), meta("target")] });
  const controller = new AbortController(); let subscribed = false; let released = false;
  service.waitForCrossSessionTaskIdle = params => {
    assert.equal(params.signal, controller.signal); subscribed = true;
    return new Promise((_resolve, reject) => {
      const abort = () => { released = true; params.signal?.removeEventListener("abort", abort); reject(params.signal?.reason); };
      if (params.signal?.aborted) abort(); else params.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  const { appControl, events } = host(service);
  try {
    const pending = appControl.handle({ workspace: local, sessionId: "sender", requestId: "idle-request", operation: { kind: "wait_task_idle", taskId: "target" }, signal: controller.signal });
    for (let i = 0; i < 10 && !subscribed; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(subscribed, true); controller.abort(new Error("Caller cancelled"));
    assert.deepEqual(await pending, { ok: false, code: "failed", message: "App control request cancelled." });
    assert.equal(released, true); assert.deepEqual(events, []); assert.equal(calls.some(([name]) => name === "sendPrompt" || name === "deleteTask"), false);
  } finally { appControl.dispose(); }
});
