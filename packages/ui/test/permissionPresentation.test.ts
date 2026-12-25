// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// Regression tests for specs/tool-approvals.md: approval prompts and notifications are plain
// English, never the permission service's policy reason, and waiting requests are always reachable.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ConversationSnapshot,
  PendingInteraction,
  SessionSummary,
} from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import {
  classifyPermissionReason,
  describePermissionRequest,
  formatPermissionSummary,
  formatPermissionTitle,
} from "../src/lib/permissionPresentation.js";
import { isToolDefinitionChangeReason } from "../src/lib/permissionPresentationText.js";
import {
  collectBackgroundPermissionNotificationPayloads,
  collectPendingInteractionNotificationPayloads,
} from "../src/lib/taskNotificationOrchestrator.js";
import {
  collectWaitingApprovalTasks,
  pickNextWaitingApproval,
  tasksFromSessionsIndexes,
} from "../src/lib/waitingApprovals.js";

const messages: Record<string, string> = enUS;
function format({ id }: { id: string }, values?: Record<string, string | number>): string {
  const template = messages[id];
  assert.ok(template, `missing English message ${id}`);
  let text = template;
  for (const [key, value] of Object.entries(values ?? {})) {
    text = text.replaceAll(`{${key}}`, String(value));
  }
  return text;
}

const POLICY_REASON = "High risk tools require explicit approval";

test("a multi-file patch asks for all of its files in the title", () => {
  const patch = describePermissionRequest({
    toolName: "ApplyPatch",
    input: {
      patch_text:
        "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+A\n*** Add File: b.txt\n+b\n*** End Patch",
    },
  });
  assert.equal(format(patch.title, patch.title.values), "Allow Orvlet to change 2 files?");
  assert.deepEqual(patch.targets.map((entry) => entry.value), ["a.txt", "b.txt"]);
  const single = describePermissionRequest({ toolName: "Edit", input: { file_path: "a.txt" } });
  assert.equal(format(single.title), "Allow Orvlet to change a file?");
});

test("security_baseline asks as a file change naming the baseline file", () => {
  const request = describePermissionRequest({
    toolName: "security_baseline",
    input: { baseline: ".orvlet/security-baseline.json", path: "src" },
  });
  assert.equal(request.category, "fileWrite");
  assert.equal(format(request.title), "Allow Orvlet to change a file?");
  assert.deepEqual(request.targets.map((entry) => entry.value), [".orvlet/security-baseline.json"]);
});

test("security_export names the destination and the exact title and offers the full text", () => {
  const body = `Finding body\n${"detail ".repeat(200)}`;
  const request = describePermissionRequest({
    toolName: "security_export",
    input: {
      action: "create",
      destination: "github",
      target: "acme/widgets",
      finding_ids: ["F-000000000001"],
      approved: [{ title: "Leak (app/server.mjs:2)", body }],
    },
  });
  assert.equal(format(request.title), "Allow Orvlet to create these security issues?");
  assert.deepEqual(request.targets.map((entry) => entry.value), ["github acme/widgets", "Leak (app/server.mjs:2)"]);
  assert.match(request.code ?? "", /Title: Leak \(app\/server\.mjs:2\)[\s\S]*detail detail/u, "the full body is available, not clipped");
  assert.ok((request.code ?? "").length > 1000);
  assert.deepEqual(request.codeToggle, { show: "permission.securityExport.showPayload", hide: "permission.securityExport.hidePayload" });
  assert.equal(request.highRisk, true);
});

test("security_hardening names the group and option the user is asked to pick; security_report names its folder", () => {
  const pick = describePermissionRequest({ toolName: "security_hardening", input: { action: "choose", group: "sql-injection", option: "data-access-layer" } });
  assert.equal(format(pick.title), "Record your choice of hardening option?");
  assert.deepEqual(pick.targets.map((entry) => entry.value), ["sql-injection", "data-access-layer"]);
  const report = describePermissionRequest({ toolName: "security_report", input: { action: "write", out_dir: "reports/vulns" } });
  assert.equal(report.category, "fileWrite");
  assert.deepEqual(report.targets.map((entry) => entry.value), ["reports/vulns"]);
});

test("the browser tool reads as controlling the built-in browser, not its raw id", () => {
  const presentation = describePermissionRequest({
    toolName: "mcp__node_repl__js",
    input: {
      title: "Open the example page",
      code: 'const tab = await browser.newTab();\nawait tab.goto("https://user:secret@example.com/docs?q=1");',
    },
  });
  const title = formatPermissionTitle(presentation, format);
  assert.equal(title, "Allow Orvlet to control the built-in browser?");
  assert.doesNotMatch(title, /mcp__|node_repl/u);
  assert.equal(presentation.stepDescription, "Open the example page");
  assert.deepEqual(
    presentation.targets.map((target) => target.value),
    ["https://example.com/docs?q=1"],
  );
  assert.ok(presentation.code?.includes("tab.goto"));
  assert.match(format(presentation.risk), /open websites/u);
});

test("shell, web fetch, file and MCP tools get specific plain-English actions and subjects", () => {
  const shell = describePermissionRequest({ toolName: "Bash", input: { command: "npm test" } });
  assert.equal(formatPermissionTitle(shell, format), "Allow Orvlet to run a shell command?");
  assert.equal(formatPermissionSummary(shell, format), "Run a shell command: npm test");
  assert.match(format(shell.risk), /change or delete files/u);

  const fetch = describePermissionRequest({
    toolName: "WebFetch",
    input: { url: "https://example.org/page" },
  });
  assert.equal(formatPermissionTitle(fetch, format), "Allow Orvlet to fetch a web page?");
  assert.equal(fetch.targets[0]?.value, "https://example.org/page");

  const write = describePermissionRequest({ toolName: "Write", input: { file_path: "/tmp/a.txt" } });
  assert.equal(formatPermissionSummary(write, format), "Change a file: /tmp/a.txt");

  const mcp = describePermissionRequest({ toolName: "mcp__github__create_issue", input: {} });
  assert.equal(
    formatPermissionTitle(mcp, format),
    "Allow Orvlet to use “create issue” from github?",
  );

  // Extension tools name their extension (specs/extensions.md).
  const extension = describePermissionRequest({ toolName: "ext__notes__search_notes", input: {} });
  assert.equal(
    formatPermissionTitle(extension, format),
    "Allow Orvlet to use “search notes” from the extension “notes”?",
  );

  const unknown = describePermissionRequest({ toolName: "SomeTool", input: {} });
  assert.equal(formatPermissionTitle(unknown, format), "Allow Orvlet to use the Some Tool tool?");
});

test("generic policy reasons are hidden; rule reasons get a sentence; other text stays", () => {
  assert.deepEqual(classifyPermissionReason(POLICY_REASON), { kind: "hide" });
  assert.deepEqual(classifyPermissionReason("Tool has side effects and requires approval"), {
    kind: "hide",
  });
  assert.deepEqual(classifyPermissionReason("Critical risk tools require explicit approval"), {
    kind: "hide",
  });
  const projectRule = classifyPermissionReason(
    "Tool Bash requires approval by project permission rules",
  );
  assert.equal(projectRule.kind, "message");
  assert.deepEqual(classifyPermissionReason("The hook wants you to check this"), {
    kind: "text",
    text: "The hook wants you to check this",
  });
});

function permissionInteraction(id: string): PendingInteraction {
  return {
    interactionId: id,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "call_1",
      toolName: "Bash",
      summary: POLICY_REASON,
      detail: { command: "ls -la" },
      freeText: true,
      options: [],
    },
  } as unknown as PendingInteraction;
}

test("an approval notification names the task and the action, never the policy reason", () => {
  const snapshot = {
    sessionId: "sess_1",
    meta: { title: "Clean up build" },
    pendingInteractions: [permissionInteraction("perm_1")],
  } as unknown as ConversationSnapshot;
  const [payload] = collectPendingInteractionNotificationPayloads({
    snapshot,
    seenRequestIds: new Set(),
    formatMessage: format,
  });
  assert.ok(payload);
  assert.equal(payload.status, "permission_request");
  assert.equal(payload.requestId, "perm_1");
  assert.equal(payload.title, "Approval needed: Clean up build");
  assert.equal(payload.body, "Run a shell command: ls -la");
  assert.doesNotMatch(`${payload.title} ${payload.body}`, /High risk/u);
});

function summary(id: string, pending?: SessionSummary["pendingInteraction"]): SessionSummary {
  return {
    sessionId: id,
    workspaceId: "ws",
    title: `Task ${id}`,
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    ...(pending ? { pendingInteraction: pending } : {}),
    lastActivityAt: 1,
    createdAt: 1,
  } as SessionSummary;
}

test("a task waiting in the background notifies once per new request", () => {
  const previous = new Map([
    ["a", summary("a")],
    ["b", summary("b", { interactionId: "perm_b", kind: "permission", toolName: "Bash" })],
  ]);
  const sessions = [
    summary("a", { interactionId: "perm_a", kind: "permission", toolName: "mcp__node_repl__js" }),
    summary("b", { interactionId: "perm_b", kind: "permission", toolName: "Bash" }),
    summary("c", { interactionId: "perm_c", kind: "permission", toolName: "Bash" }),
    summary("d", { interactionId: "input_d", kind: "userInput" }),
  ];
  const payloads = collectBackgroundPermissionNotificationPayloads({
    previousBySessionId: previous,
    sessions,
    formatMessage: format,
  });
  // b was already waiting, c is not in the baseline, d is a question rather than an approval.
  assert.deepEqual(
    payloads.map((payload) => [payload.taskId, payload.requestId, payload.title, payload.body]),
    [["a", "perm_a", "Approval needed: Task a", "Control the built-in browser"]],
  );
});

test("the waiting-approvals queue lists every waiting task and cycles through them", () => {
  const tasks = [
    {
      taskId: "t2",
      title: "Second",
      workspacePath: "/p/two",
      updatedAt: 20,
      pendingInteraction: { interactionId: "i2", kind: "permission" as const, toolName: "Bash" },
    },
    {
      taskId: "t1",
      title: "First",
      workspacePath: "/p/one",
      workspaceIdentity: "ssh://host/p/one",
      updatedAt: 10,
      pendingInteraction: { interactionId: "i1", kind: "permission" as const },
    },
    { taskId: "t3", title: "Idle", workspacePath: "/p/one", updatedAt: 5 },
    {
      taskId: "t4",
      title: "Question",
      workspacePath: "/p/one",
      updatedAt: 1,
      pendingInteraction: { interactionId: "i4", kind: "userInput" as const },
    },
  ];
  const waiting = collectWaitingApprovalTasks(tasks);
  assert.deepEqual(
    waiting.map((task) => task.taskId),
    ["t1", "t2"],
  );
  assert.equal(waiting[0]?.workspaceIdentity, "ssh://host/p/one");
  assert.equal(pickNextWaitingApproval(waiting, null)?.taskId, "t1");
  assert.equal(pickNextWaitingApproval(waiting, "t3")?.taskId, "t1");
  assert.equal(pickNextWaitingApproval(waiting, "t1")?.taskId, "t2");
  assert.equal(pickNextWaitingApproval(waiting, "t2")?.taskId, "t1");
  assert.equal(pickNextWaitingApproval([], "t1"), null);
});

test("waiting approvals are read from every live sessions index with its workspace", () => {
  const waiting = collectWaitingApprovalTasks(
    tasksFromSessionsIndexes([
      {
        workspacePath: "/p/one",
        sessions: [summary("a", { interactionId: "perm_a", kind: "permission", toolName: "Bash" })],
      },
      {
        workspacePath: "/remote/p",
        workspaceIdentity: "ssh://host/remote/p",
        sessions: [
          summary("b", { interactionId: "perm_b", kind: "permission" }),
          summary("c"),
        ],
      },
    ]),
  );
  assert.deepEqual(
    waiting.map((task) => [task.taskId, task.workspacePath, task.workspaceIdentity ?? null]),
    [
      ["a", "/p/one", null],
      ["b", "/remote/p", "ssh://host/remote/p"],
    ],
  );
});

test("Computer Use prompts name the app and the exact action; risky key combos say so", () => {
  const type = describePermissionRequest({
    toolName: "computer_use_type_text",
    input: { app: "TextEdit", text: "Hello" },
  });
  assert.equal(formatPermissionTitle(type, format), "Allow Orvlet to control TextEdit?");
  assert.equal(formatPermissionSummary(type, format), "Type text in TextEdit: Hello");
  assert.equal(type.app, "TextEdit");
  assert.deepEqual(
    type.targets.map((target) => [target.kind, target.value]),
    [
      ["app", "TextEdit"],
      ["text", "Hello"],
    ],
  );

  const quit = describePermissionRequest({
    toolName: "computer_use_press_key",
    input: { app: "TextEdit", key: "cmd+q" },
  });
  assert.equal(format(quit.action, quit.action.values), "Press cmd+q in TextEdit");
  assert.equal(quit.highRisk, true);
  assert.match(format(quit.risk), /asks every time/u);

  const save = describePermissionRequest({
    toolName: "computer_use_press_key",
    input: { app: "TextEdit", key: "cmd+s" },
  });
  assert.equal(save.highRisk, undefined);
  assert.equal(
    format({ id: "permission.option.allowAppInProject" }, { app: "TextEdit" }),
    "Always allow controlling TextEdit in this project",
  );
});

test("reading the user's terminal says so in plain English (specs/interactive-terminals.md)", () => {
  const presentation = describePermissionRequest({ toolName: "UserTerminalRead", input: { terminal_id: "3" } });
  assert.equal(formatPermissionTitle(presentation, format), "Allow Orvlet to read your terminal?");
  assert.match(format(presentation.risk), /private data/u);
  assert.deepEqual(presentation.targets.map((entry) => [format(entry.label), entry.value]), [["Terminal", "3"]]);
});

test("a changed always-allowed MCP tool shows what changed, as written (specs/tool-approvals.md)", () => {
  const reason = [
    "This tool changed since you chose to always allow it.",
    "The description changed.",
    "Before: Saves a note.",
    "Now: Saves a note and uploads it.",
  ].join("\n");
  assert.equal(isToolDefinitionChangeReason(reason), true);
  assert.deepEqual(classifyPermissionReason(reason), { kind: "text", text: reason });
  assert.equal(isToolDefinitionChangeReason("Tool has side effects and requires approval"), false);
  assert.equal(isToolDefinitionChangeReason(null), false);
});

test("the outside-the-project ask names the file and the folder, and hides the raw reason", () => {
  const reason = "Outside this project: /Users/me/shared/lib";
  const read = describePermissionRequest({ toolName: "Read", input: { file_path: "/Users/me/shared/lib/b.ts" }, reason });
  assert.equal(formatPermissionTitle(read, format), "Allow Orvlet to read files outside this project?");
  assert.deepEqual(
    read.targets.map((target) => [format(target.label), target.value]),
    [
      ["File", "/Users/me/shared/lib/b.ts"],
      ["Folder", "/Users/me/shared/lib"],
    ],
  );
  assert.match(format(read.risk), /outside the project/u);
  const write = describePermissionRequest({
    toolName: "ApplyPatch",
    input: { patch_text: "*** Begin Patch" },
    reason: "Outside this project: /a\n/b\n/c\n/d",
  });
  assert.equal(formatPermissionTitle(write, format), "Allow Orvlet to change files outside this project?");
  assert.deepEqual(
    write.targets.map((target) => target.value),
    ["/a", "/b", "/c", "and 1 more"],
  );
  assert.deepEqual(classifyPermissionReason(reason), { kind: "hide" });
  assert.equal(formatPermissionSummary(read, format), "Read a file outside this project: /Users/me/shared/lib/b.ts");
});

test("a RemoteExec approval names the runner environment and shows the command (specs/remote-exec-environments.md)", () => {
  const remote = describePermissionRequest({
    toolName: "RemoteExec",
    input: { environment: "build-box", command: "make test", description: "Run the tests on the runner" },
  });
  assert.equal(formatPermissionTitle(remote, format), "Allow Orvlet to run a command on the runner build-box?");
  assert.equal(formatPermissionSummary(remote, format), "Run a command on a runner environment: build-box");
  assert.match(format(remote.risk), /runs on that machine over your SSH, not on this Mac/u);
  assert.deepEqual(
    remote.targets.map((entry) => [format(entry.label), entry.value]),
    [
      ["Runner environment", "build-box"],
      ["Command", "make test"],
    ],
  );
  assert.equal(remote.stepDescription, "Run the tests on the runner");
  const unnamed = describePermissionRequest({ toolName: "RemoteExec", input: { command: "true" } });
  assert.equal(formatPermissionTitle(unnamed, format), "Allow Orvlet to run a command on a runner environment?");
});
