// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appControlCommands.test.ts
// App control in the window (specs/app-control-tools.md): each relayed command runs one existing
// handler, invalid commands change nothing, and the prompts name the action and the project.
import assert from "node:assert/strict";
import test from "node:test";
import type { AppControlSettings } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  applyAppControlCommand,
  runAppControlCommand,
  type AppControlWindowHost,
} from "../src/app-control/appControlCommands.js";
import { createAppControlPlatformActions } from "../src/app-control/appControlPlatformActions.js";
import { describePermissionRequest } from "../src/lib/permissionPresentation.js";

function fakeHost(overrides: Partial<AppControlWindowHost> = {}) {
  const calls: string[] = [];
  let sidebarVisible = true;
  let settings: AppControlSettings = {
    theme: "system",
    font_size: 14,
    task_notifications: true,
    notification_sound: true,
    sidebar_sort: "updated",
  };
  const host: AppControlWindowHost = {
    selectTask: (taskId) => calls.push(`selectTask:${taskId}`),
    openDiff: () => calls.push("openDiff"),
    openTerminal: () => calls.push("openTerminal"),
    openBrowser: () => (calls.push("openBrowser"), true),
    openLatestPlan: () => (calls.push("openLatestPlan"), false),
    openFileTree: () => (calls.push("openFileTree"), true),
    openFile: (path, line) => calls.push(`openFile:${path}:${line ?? ""}`),
    isSidebarVisible: () => sidebarVisible,
    toggleSidebar: () => {
      sidebarVisible = !sidebarVisible;
      calls.push("toggleSidebar");
    },
    setSidebarView: (view) => (calls.push(`sidebarView:${view}`), true),
    setSidebarNeedsAttention: (on) => calls.push(`attention:${on}`),
    runSplit: (action) => (calls.push(`split:${action}`), true),
    focusWindow: () => calls.push("focusWindow"),
    readSettings: () => settings,
    applySetting: (key, value) => {
      calls.push(`setting:${key}=${String(value)}`);
      settings = { ...settings, [key]: value };
    },
    openInEditor: async () => ({ ok: false, message: "unused" }),
    revealPath: async () => ({ ok: false, message: "unused" }),
    installMcpPreset: async () => ({ ok: false, message: "unused" }),
    openFeedbackReport: () => calls.push("openFeedbackReport"),
    ...overrides,
  };
  return { host, calls };
}

test("each command runs exactly its existing handler", () => {
  const { host, calls } = fakeHost();
  assert.equal(applyAppControlCommand({ kind: "open_task", taskId: "t9" }, host).ok, true);
  assert.equal(applyAppControlCommand({ kind: "show_pane", pane: "diff" }, host).ok, true);
  assert.equal(applyAppControlCommand({ kind: "show_pane", pane: "terminal" }, host).ok, true);
  assert.equal(applyAppControlCommand({ kind: "show_pane", pane: "browser" }, host).ok, true);
  assert.equal(applyAppControlCommand({ kind: "show_pane", pane: "files" }, host).ok, true);
  const plan = applyAppControlCommand({ kind: "show_pane", pane: "plan" }, host);
  assert.deepEqual(plan, { ok: false, message: "The open task shows no plan." });
  assert.equal(applyAppControlCommand({ kind: "open_file", path: "/w/src/a.ts", line: 12 }, host).ok, true);
  assert.deepEqual(calls, [
    "selectTask:t9",
    "openDiff",
    "openTerminal",
    "openBrowser",
    "openFileTree",
    "openLatestPlan",
    "openFile:/w/src/a.ts:12",
  ]);
});

test("agent feedback report commands open only the local review dialog", () => {
  const drafts: Array<{ title: string; body: string }> = [];
  const { host } = fakeHost({ openFeedbackReport: (draft) => drafts.push(draft) });
  const result = applyAppControlCommand(
    { kind: "draft_feedback_report", title: "Tool failed", body: "The command returned an error." },
    host,
  );
  assert.deepEqual(result, { ok: true, message: "Opened the report preview for review." });
  assert.deepEqual(drafts, [{ title: "Tool failed", body: "The command returned an error." }]);
  assert.equal(applyAppControlCommand({ kind: "draft_feedback_report", title: "", body: "x" }, host).ok, false);
  assert.equal(drafts.length, 1, "invalid input changes nothing");
});

test("layout changes toggle only when needed and report what was done", () => {
  const { host, calls } = fakeHost();
  const result = applyAppControlCommand(
    {
      kind: "set_layout",
      layout: { sidebarVisible: true, sidebarView: "timeline", sidebarNeedsAttention: true, split: "right", focusWindow: true },
    },
    host,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["sidebarView:timeline", "attention:true", "split:right", "focusWindow"]);
  applyAppControlCommand({ kind: "set_layout", layout: { sidebarVisible: false } }, host);
  assert.equal(calls.at(-1), "toggleSidebar");
  const noSplit = fakeHost({ runSplit: () => false });
  const refused = applyAppControlCommand({ kind: "set_layout", layout: { split: "down" } }, noSplit.host);
  assert.equal(refused.ok, false);
});

test("settings: reads report the safe values, changes apply only the allowlist", () => {
  const { host, calls } = fakeHost();
  const read = applyAppControlCommand({ kind: "read_settings" }, host);
  assert.deepEqual(read.settings, {
    theme: "system",
    font_size: 14,
    task_notifications: true,
    notification_sound: true,
    sidebar_sort: "updated",
  });
  const changed = applyAppControlCommand({ kind: "change_setting", key: "theme", value: "dark" }, host);
  assert.equal(changed.ok, true);
  assert.equal(changed.settings?.theme, "dark");
  assert.deepEqual(calls, ["setting:theme=dark"]);
  for (const command of [
    { kind: "change_setting", key: "permission_mode", value: "yolo" },
    { kind: "change_setting", key: "font_size", value: 99 },
    { kind: "run_command", command: "open -a Terminal" },
    { kind: "show_pane", pane: "settings" },
    null,
  ]) {
    assert.equal(applyAppControlCommand(command, host).ok, false, JSON.stringify(command));
  }
  assert.deepEqual(calls, ["setting:theme=dark"], "nothing else ran");
});

test("a read-only project refuses panes that need a writable folder", () => {
  const { host, calls } = fakeHost({ readOnlyReason: "The folder is unavailable." });
  assert.equal(applyAppControlCommand({ kind: "show_pane", pane: "terminal" }, host).ok, false);
  assert.equal(applyAppControlCommand({ kind: "open_file", path: "/w/a" }, host).ok, false);
  assert.deepEqual(calls, []);
});

function format(message: { id: string; values?: Record<string, string | number> }): string {
  let text = (enUS as Record<string, string>)[message.id] ?? message.id;
  for (const [key, value] of Object.entries(message.values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
}

test("prompts say what Orvlet's agent wants to do and where", () => {
  const create = describePermissionRequest({ toolName: "app_create_task", input: { title: "Docs", project: "orvlet" } });
  assert.equal(create.category, "appControl");
  assert.equal(format(create.title), "Allow Orvlet's agent to open a new task in orvlet?");
  assert.equal(create.targets[0]?.value, "Docs");
  const rename = describePermissionRequest({ toolName: "app_update_task", input: { task_id: "t1", title: "X", project: "orvlet" } });
  assert.equal(format(rename.title), "Allow Orvlet's agent to rename a task in orvlet?");
  const archive = describePermissionRequest({ toolName: "app_update_task", input: { task_id: "t1", archived: true, project: "orvlet" } });
  assert.equal(format(archive.title), "Allow Orvlet's agent to archive a task in orvlet?");
  const pane = describePermissionRequest({ toolName: "app_show_pane", input: { pane: "diff" } });
  assert.equal(format(pane.title), "Allow Orvlet's agent to show the diff pane?");
  const file = describePermissionRequest({ toolName: "app_open_file", input: { path: "src/a.ts", line: 4 } });
  assert.equal(file.targets[0]?.value, "src/a.ts:4");
  const theme = describePermissionRequest({ toolName: "app_change_setting", input: { key: "theme", value: "dark" } });
  assert.equal(format(theme.title), "Allow Orvlet's agent to change the theme to dark?");
  assert.equal(theme.highRisk, true);
  assert.match(format(theme.risk), /can never change permissions, credentials, providers or security settings/u);
  const layout = describePermissionRequest({ toolName: "app_set_layout", input: { sidebar_visible: false, split: "right" } });
  assert.deepEqual(layout.targets.map((entry) => entry.value), ["Hide the sidebar", "Split View: right"]);
  // A model-invented project name never reaches the prompt: the runtime replaces it before asking
  // (core test), and a missing name reads "this project".
  const missing = describePermissionRequest({ toolName: "app_create_task", input: {} });
  assert.equal(format(missing.title), "Allow Orvlet's agent to open a new task in this project?");
  const editor = describePermissionRequest({ toolName: "app_open_in_editor", input: { path: "src/a.ts" } });
  assert.equal(format(editor.title), "Allow Orvlet's agent to open this in your code editor?");
  assert.equal(editor.targets[0]?.value, "src/a.ts");
  const reveal = describePermissionRequest({ toolName: "app_reveal_path", input: { path: "src" } });
  assert.equal(format(reveal.title), "Allow Orvlet's agent to show this in Finder?");
  assert.equal(reveal.targets[0]?.value, "src");
  // dry_run defaults to true: only an explicit false prunes.
  const list = describePermissionRequest({ toolName: "app_clean_worktrees", input: { project: "orvlet" } });
  assert.equal(format(list.title), "Allow Orvlet's agent to check orvlet for stale Git worktree records?");
  assert.match(String(list.targets[0]?.value), /^Dry run/u);
  const clean = describePermissionRequest({ toolName: "app_clean_worktrees", input: { dry_run: false, project: "orvlet" } });
  assert.equal(format(clean.title), "Allow Orvlet's agent to prune stale Git worktree records in orvlet?");
  assert.match(String(clean.targets[0]?.value), /No folder or branch is deleted/u);
});

test("row 1783: creating a worktree names the project, the name and the starting point, and says what stays untouched", () => {
  const create = describePermissionRequest({ toolName: "app_create_worktree", input: { name: "fix-login", base_ref: "release/1", project: "orvlet" } });
  assert.equal(format(create.title), "Allow Orvlet's agent to create a Git worktree of orvlet?");
  assert.deepEqual(create.targets.map((entry) => entry.value).slice(0, 2), ["fix-login", "release/1"]);
  assert.match(format(create.risk), /Your project folder, its branch and its files are not changed/u);
  const bare = describePermissionRequest({ toolName: "app_create_worktree", input: { project: "orvlet" } });
  assert.equal(bare.targets[0]?.value, "The project's current commit");
  assert.match(String(bare.targets.at(-1)?.value), /no task is started/u);
});

test("starting a task shows the whole first message before the user approves", () => {
  const short = describePermissionRequest({
    toolName: "app_start_task",
    input: { prompt: "Draft the release notes.", title: "Release notes", project: "orvlet" },
  });
  assert.equal(format(short.title), "Allow Orvlet's agent to start a new task in orvlet?");
  assert.equal(short.highRisk, true);
  assert.match(format(short.risk), /Ask before changes/u);
  assert.deepEqual(short.targets.map((entry) => entry.value), ["Release notes", "Draft the release notes."]);
  assert.equal(short.code, undefined);
  // A long message is clipped in the target line and shown in full behind a disclosure.
  const long = "Step. ".repeat(100).trim();
  const clipped = describePermissionRequest({ toolName: "app_start_task", input: { prompt: long, project: "orvlet" } });
  assert.ok(String(clipped.targets[0]?.value).endsWith("…"));
  assert.equal(clipped.code, long);
  assert.equal(format({ id: clipped.codeToggle!.show }), "Show the full message");
  assert.equal(format({ id: clipped.codeToggle!.hide }), "Hide the full message");
});

test("starting a worker shows its selected provider, model and reasoning before approval", () => {
  const request = describePermissionRequest({
    toolName: "app_start_worker",
    input: {
      prompt: "Review the service tests and report the missing cases.",
      title: "Service review",
      provider_id: "local-mlx",
      model_id: "mlx-coder-32b",
      reasoning_level: "high",
      project: "orvlet",
    },
  });

  assert.equal(format(request.title), "Allow Orvlet's agent to start a worker in orvlet using local-mlx / mlx-coder-32b?");
  assert.equal(format(request.action), "Start a worker task");
  assert.equal(request.highRisk, true);
  assert.match(format(request.risk), /Ask before changes/u);
  assert.deepEqual(request.targets.map((entry) => entry.value), [
    "Service review",
    "local-mlx / mlx-coder-32b",
    "high",
    "Review → fix if requested → tests → ledger → explicitly approved merge-to-main → completion → archive",
    "Review the service tests and report the missing cases.",
  ]);

  const defaultReasoning = describePermissionRequest({
    toolName: "app_start_worker",
    input: { prompt: "Summarize the changed APIs.", provider_id: "cloud", model_id: "reviewer" },
  });
  assert.equal(defaultReasoning.targets[1]?.value, "Provider default");

  const longPrompt = "Inspect this behavior. ".repeat(20).trim();
  const longRequest = describePermissionRequest({
    toolName: "app_start_worker",
    input: { prompt: longPrompt, provider_id: "local", model_id: "worker" },
  });
  const firstMessage = longRequest.targets.find(
    (entry) => entry.label.id === "permission.target.appControl.firstMessage",
  );
  assert.ok(firstMessage, "the approval must identify the first message");
  assert.ok(firstMessage.value.endsWith("…"));
  assert.ok(firstMessage.value.length < longPrompt.length);
  assert.ok(longPrompt.startsWith(firstMessage.value.slice(0, -1)));
  assert.equal(longRequest.code, longPrompt);
});

test("adding a folder and creating a branch show the folder, the reason and the branch", () => {
  const folder = describePermissionRequest({
    toolName: "app_add_project_folder",
    input: { path: "/Users/me/shared", reason: "The app imports it.", project: "orvlet" },
  });
  assert.equal(format(folder.title), "Allow Orvlet's agent to add a folder to orvlet?");
  assert.equal(folder.highRisk, true);
  assert.match(format(folder.risk), /read and change files in this folder/u);
  assert.deepEqual(folder.targets.map((entry) => entry.value), ["/Users/me/shared", "The app imports it."]);
  const branch = describePermissionRequest({ toolName: "app_create_branch", input: { name: "fix/login", project: "orvlet" } });
  assert.equal(format(branch.title), "Allow Orvlet's agent to create and switch to the branch fix/login in orvlet?");
  assert.equal(branch.targets[0]?.value, "fix/login");
  assert.match(String(branch.targets[1]?.value), /Nothing is pushed/u);
  assert.match(format(branch.risk), /changes the Git branch of this project/u);
  const create = describePermissionRequest({ toolName: "app_create_branch", input: { name: "later", switch: false, project: "orvlet" } });
  assert.equal(format(create.title), "Allow Orvlet's agent to create the branch later in orvlet?");
});

// ── Editor and Finder through the platform service ──

function fakePlatform(options: {
  editors?: Array<{ id: string; name: string }>;
  open?: (editorId: string, path: string) => { success: boolean; error?: string };
  fileManager?: { success: boolean; error?: string };
}) {
  const calls: string[] = [];
  const platform = {
    getInstalledEditors: async () => (options.editors ?? []).map((editor) => ({ ...editor, iconDataUrl: "" })),
    openInEditor: async (editorId: string, path: string) => {
      calls.push(`open:${editorId}:${path}`);
      return options.open?.(editorId, path) ?? { success: true };
    },
    openInFileManager: async (path: string) => {
      calls.push(`fileManager:${path}`);
      return options.fileManager ?? { success: true };
    },
  };
  return { platform, calls };
}

const EDITORS = [
  { id: "finder", name: "Finder" },
  { id: "vscode", name: "VS Code" },
  { id: "zed", name: "Zed" },
];

test("open in editor uses the requested or preferred installed editor and reports the platform's answer", async () => {
  const ok = fakePlatform({ editors: EDITORS });
  const actions = createAppControlPlatformActions({ platform: ok.platform, isRemoteWorkspace: false, preferredEditorId: () => "zed" });
  assert.deepEqual(await actions.openInEditor("/w/a.ts"), { ok: true, message: "Opened /w/a.ts in Zed." });
  assert.deepEqual(await actions.openInEditor("/w/a.ts", "vs code"), { ok: true, message: "Opened /w/a.ts in VS Code." });
  assert.deepEqual(ok.calls, ["open:zed:/w/a.ts", "open:vscode:/w/a.ts"]);
  // Finder is not a code editor.
  const unknown = await actions.openInEditor("/w/a.ts", "finder");
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /finder is not installed\. Installed editors: VS Code, Zed\./u);

  const failing = fakePlatform({ editors: EDITORS, open: () => ({ success: false, error: "spawn failed" }) });
  const failed = await createAppControlPlatformActions({ platform: failing.platform, isRemoteWorkspace: false, preferredEditorId: () => null }).openInEditor("/w/a.ts");
  assert.deepEqual(failed, { ok: false, message: "VS Code did not open /w/a.ts: spawn failed" });

  const none = fakePlatform({ editors: [{ id: "finder", name: "Finder" }] });
  const noEditor = await createAppControlPlatformActions({ platform: none.platform, isRemoteWorkspace: false, preferredEditorId: () => null }).openInEditor("/w");
  assert.deepEqual(noEditor, { ok: false, message: "No code editor was found on this Mac." });
  assert.deepEqual(none.calls, [], "nothing is opened when no editor exists");
});

test("reveal uses Finder, falls back to the file manager, and never reports success for a failure", async () => {
  const ok = fakePlatform({ editors: EDITORS });
  const actions = createAppControlPlatformActions({ platform: ok.platform, isRemoteWorkspace: false, preferredEditorId: () => null });
  assert.deepEqual(await actions.revealPath("/w/src/a.ts"), { ok: true, message: "Showed /w/src/a.ts in Finder." });
  assert.deepEqual(ok.calls, ["open:finder:/w/src/a.ts"]);

  const both = fakePlatform({ open: () => ({ success: false, error: "no Finder" }), fileManager: { success: false, error: "denied" } });
  const failed = await createAppControlPlatformActions({ platform: both.platform, isRemoteWorkspace: false, preferredEditorId: () => null }).revealPath("/w");
  assert.deepEqual(failed, { ok: false, message: "Finder did not show /w: denied" });
});

test("a remote project is refused before anything opens", async () => {
  const remote = fakePlatform({ editors: EDITORS });
  const actions = createAppControlPlatformActions({ platform: remote.platform, isRemoteWorkspace: true, preferredEditorId: () => "vscode" });
  assert.equal((await actions.openInEditor("/srv/app")).ok, false);
  assert.equal((await actions.revealPath("/srv/app")).ok, false);
  assert.deepEqual(remote.calls, []);
});

test("install_mcp_preset is relayed to the window with only the preset name", async () => {
  const seen: string[] = [];
  const { host } = fakeHost({ installMcpPreset: async (name) => (seen.push(name), { ok: true, message: "opened" }) });
  assert.deepEqual(await runAppControlCommand({ kind: "install_mcp_preset", name: "github" }, host), { ok: true, message: "opened" });
  assert.equal((await runAppControlCommand({ kind: "install_mcp_preset", name: "x", token: "ghp_secret" }, host)).ok, false, "no extra fields, so no secret slot");
  assert.equal((await runAppControlCommand({ kind: "install_mcp_preset" }, host)).ok, false);
  assert.deepEqual(seen, ["github"]);
});

test("runAppControlCommand waits for the platform commands and applies the others at once", async () => {
  const seen: string[] = [];
  const { host } = fakeHost({
    openInEditor: async (path, editor) => (seen.push(`editor:${path}:${editor ?? ""}`), { ok: false, message: "not opened" }),
    revealPath: async (path) => (seen.push(`reveal:${path}`), { ok: true, message: "shown" }),
  });
  assert.deepEqual(await runAppControlCommand({ kind: "open_in_editor", path: "/w/a.ts", editor: "zed" }, host), { ok: false, message: "not opened" });
  assert.deepEqual(await runAppControlCommand({ kind: "reveal_path", path: "/w" }, host), { ok: true, message: "shown" });
  assert.equal((await runAppControlCommand({ kind: "open_task", taskId: "t1" }, host)).ok, true);
  assert.equal((await runAppControlCommand({ kind: "reveal_path" }, host)).ok, false, "a command without a path is invalid");
  const readOnly = fakeHost({ readOnlyReason: "the folder is unavailable" });
  assert.match((await runAppControlCommand({ kind: "open_in_editor", path: "/w" }, readOnly.host)).message, /read-only/u);
  assert.deepEqual(seen, ["editor:/w/a.ts:zed", "reveal:/w"]);
});

test("cross-session task messages show their exact destination and content before approval", () => {
  const sent = describePermissionRequest({
    toolName: "app_message_task",
    input: { task_id: "task-target-4", message: "Review this change and report the result.", project: "orvlet" },
  });
  assert.equal(format(sent.title), "Allow Orvlet's agent to send a message to another task in orvlet?");
  assert.equal(format(sent.action), "Send a task message");
  assert.match(format(sent.risk), /destination task receives this exact message/u);
  assert.equal(sent.highRisk, true);
  assert.deepEqual(sent.targets.map((entry) => entry.value), ["task-target-4", "Review this change and report the result."]);
  assert.equal(sent.code, undefined);

  const longMessage = "Review this exact task message. ".repeat(20).trim();
  const longSent = describePermissionRequest({
    toolName: "app_message_task",
    input: { task_id: "task-target-4", message: longMessage },
  });
  assert.ok(String(longSent.targets.at(-1)?.value).endsWith("…"));
  assert.equal(longSent.code, longMessage);
  assert.equal(format({ id: longSent.codeToggle!.show }), "Show the full message");

  const policy = describePermissionRequest({
    toolName: "app_set_inbound_message_policy",
    input: { policy: "hold" },
  });
  assert.equal(format(policy.action), "Change inbound message policy");
  assert.deepEqual(policy.targets.map((entry) => entry.value), ["This task will hold messages from other tasks."]);
  assert.match(format(policy.risk), /Future messages from other tasks/u);

  const resolution = describePermissionRequest({
    toolName: "app_resolve_pending_message",
    input: {
      message_id: "call_send_1",
      from_task_id: "task-source-8",
      message_preview: "The exact held message body.",
      decision: "accept",
    },
  });
  assert.deepEqual(resolution.targets.map((entry) => entry.value), [
    "task-source-8",
    "Message call_send_1: accept",
    "The exact held message body.",
  ]);
  assert.equal(format(resolution.title), "Allow Orvlet's agent to accept this held message in this project?");
  assert.match(format(resolution.risk), /Accepting admits it to this task's normal input/u);

  const wait = describePermissionRequest({
    toolName: "app_wait_task_idle",
    input: { task_id: "task-target-4", timeout_ms: 2000, project: "orvlet" },
  });
  assert.equal(format(wait.title), "Allow Orvlet's agent to wait until another task in orvlet goes idle?");
  assert.equal(format(wait.action), "Wait for a task to go idle");
  assert.match(format(wait.risk), /up to 2 s.*not changed/u);
  assert.doesNotMatch(format(wait.risk), /changes what this window shows/u);
  assert.deepEqual(wait.targets.map((entry) => entry.value), ["task-target-4", "Up to 2 s"]);
  const defaultWait = describePermissionRequest({ toolName: "app_wait_task_idle", input: { task_id: "t" } });
  assert.deepEqual(defaultWait.targets.map((entry) => entry.value), ["t", "Up to 20 s"]);
});

test("row 3213: a worktree handoff names the project and the direction", () => {
  const card = describePermissionRequest({ toolName: "app_worktree_handoff", input: { direction: "to_checkout", mode: "squash", project: "orvlet" } });
  assert.equal(format(card.title), "Allow Orvlet's agent to move work between orvlet and a worktree?");
  assert.deepEqual(card.targets.map((entry) => entry.value), ["To the project checkout", "squash"]);
});
