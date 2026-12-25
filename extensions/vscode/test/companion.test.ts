// Run with: pnpm exec tsx --test extensions/vscode/test/companion.test.ts
// specs/ide-companion.md: the companion against a fake bridge and a stub UI (no VS Code): what is
// published, what is never shared, pause/resume and clear, sequences, the ask flow through the
// confirmation methods, and open task.
import assert from "node:assert/strict";
import test from "node:test";
import { mcpBridgeParamsSchemas, type McpBridgeTask } from "@orvlet/shared/mcp-bridge";
import {
  IdeCompanion,
  type BridgeCaller,
  type CompanionStatus,
  type CompanionUi,
  type TaskChoice,
} from "../src/companion.ts";
import { buildEditorContext, type EditorState } from "../src/editorContext.ts";
import type { IdeTaskDiffDocument } from "../src/taskDiffDocument.ts";

const FOLDER = "/Users/me/project";
const SOURCE = "source_1234567890";

function editor(overrides: Partial<NonNullable<EditorState["active"]>> = {}, openTabs: EditorState["openTabs"] = []): EditorState {
  return {
    trusted: true,
    active: {
      scheme: "file",
      fsPath: `${FOLDER}/src/app.ts`,
      folder: { scheme: "file", fsPath: FOLDER },
      selection: { startLine: 12, endLine: 20, text: "const answer = 42;" },
      ...overrides,
    },
    openTabs,
  };
}

const TASK: McpBridgeTask = {
  taskId: "task-1",
  title: "Fix the parser",
  project: "project",
  workspace: FOLDER,
  remote: false,
  status: "done",
  since: 1,
};

interface Call {
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}

function harness(options: { share?: boolean } = {}) {
  const calls: Call[] = [];
  const statuses: CompanionStatus[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const answers = {
    fail: new Map<string, { code: string; message: string }>(),
    pick: undefined as TaskChoice | undefined,
    text: "What does this do?" as string | undefined,
    mode: "ask" as "ask" | "plan" | undefined,
    openAfter: false,
  };
  const diffs: IdeTaskDiffDocument[] = [];
  const diffTaskIds: string[] = [];
  const bridge: BridgeCaller = {
    async call(method, params, timeoutMs) {
      // Every request the companion makes must pass the bridge's own strict schema.
      const parsed = mcpBridgeParamsSchemas[method].safeParse(params);
      assert.ok(parsed.success, `${method} params must be valid: ${JSON.stringify(parsed.error?.issues)}`);
      calls.push({ method, params: params as Record<string, unknown>, ...(timeoutMs ? { timeoutMs } : {}) });
      const failure = answers.fail.get(method);
      if (failure) throw Object.assign(new Error(failure.message), failure);
      switch (method) {
        case "tasks.list":
          return { tasks: [TASK] } as never;
        case "tasks.start":
          return { taskId: "task-new", workspace: FOLDER } as never;
        case "tasks.send":
          return { taskId: TASK.taskId } as never;
        case "tasks.open":
          return { opened: true } as never;
        case "tasks.diff":
          return {
            taskId: TASK.taskId,
            title: TASK.title,
            files: [{ path: "src/app.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const answer = 42;\n+console.log(answer);" }],
            omittedFiles: 0,
            olderRowsOmitted: false,
          } as never;
        case "context.clear":
          return { cleared: true } as never;
        default:
          return { delivered: true } as never;
      }
    },
  };
  const ui: CompanionUi = {
    setStatus: (status) => statuses.push(status),
    pickTask: async () => answers.pick,
    askText: async () => answers.text,
    pickMode: async () => answers.mode,
    info: async (message, action) => {
      infos.push(message);
      return Boolean(action) && answers.openAfter;
    },
    error: (message) => errors.push(message),
    showDiff: async (document, taskId) => {
      diffs.push(document);
      diffTaskIds.push(taskId);
    },
  };
  const companion = new IdeCompanion({
    bridge,
    ui,
    app: "Visual Studio Code",
    source: SOURCE,
    shareAutomatically: () => options.share ?? true,
  });
  return { companion, calls, statuses, errors, infos, answers, diffs, diffTaskIds };
}

test("the editor context: relative paths, open files in the folder only, selection lines", () => {
  const built = buildEditorContext(
    editor({}, [
      { scheme: "file", fsPath: `${FOLDER}/src/app.ts` },
      { scheme: "file", fsPath: `${FOLDER}/README.md` },
      { scheme: "file", fsPath: "/Users/me/other/secret-plan.md" },
      { scheme: "untitled", fsPath: "Untitled-1", untitled: true },
      { scheme: "vscode-remote", fsPath: `${FOLDER}/remote.ts` },
    ]),
    "Visual Studio Code",
  );
  assert.ok(built.ok);
  assert.equal(built.workspace, FOLDER);
  assert.deepEqual(built.context, {
    app: "Visual Studio Code",
    activeFile: "src/app.ts",
    selection: { path: "src/app.ts", startLine: 12, endLine: 20, text: "const answer = 42;" },
    openFiles: ["src/app.ts", "README.md"],
  });
});

test("nothing is shared outside a trusted file: folder", () => {
  assert.deepEqual(buildEditorContext({ ...editor(), trusted: false }, "Code"), { ok: false, reason: "untrusted" });
  assert.deepEqual(buildEditorContext(editor({ untitled: true }), "Code"), { ok: false, reason: "no_editor" });
  assert.deepEqual(buildEditorContext(editor({ scheme: "vscode-remote" }), "Code"), { ok: false, reason: "no_editor" });
  assert.deepEqual(buildEditorContext(editor({ folder: undefined }), "Code"), { ok: false, reason: "not_in_folder" });
  assert.deepEqual(
    buildEditorContext(editor({ folder: { scheme: "vscode-remote", fsPath: FOLDER } }), "Code"),
    { ok: false, reason: "not_in_folder" },
  );
  assert.deepEqual(buildEditorContext(editor({ fsPath: "/Users/me/elsewhere/a.ts" }), "Code"), {
    ok: false,
    reason: "not_in_folder",
  });
  assert.deepEqual(buildEditorContext({ trusted: true, openTabs: [] }, "Code"), { ok: false, reason: "no_editor" });
});

test("no selection text from a file that may contain secrets; long selections are cut and marked", () => {
  const secret = buildEditorContext(editor({ fsPath: `${FOLDER}/.env`, selection: { startLine: 1, endLine: 1, text: "TOKEN=abc" } }), "Code");
  assert.ok(secret.ok);
  assert.equal(secret.secretSkipped, true);
  assert.equal(secret.context.selection, undefined);
  assert.equal(secret.context.activeFile, ".env");
  assert.doesNotMatch(JSON.stringify(secret.context), /TOKEN=abc/);

  const long = buildEditorContext(editor({ selection: { startLine: 1, endLine: 900, text: "x".repeat(9_000) } }), "Code");
  assert.ok(long.ok);
  assert.equal(long.context.selection?.text.length, 8_000);
  assert.equal(long.context.selection?.truncated, true);
});

test("publishes on editor changes, skips identical context, and increments the sequence", async () => {
  const { companion, calls, statuses } = harness();
  await companion.onEditorChanged(editor());
  await companion.onEditorChanged(editor());
  await companion.onEditorChanged(editor({ selection: { startLine: 3, endLine: 3, text: "let a;" } }));
  await companion.onEditorChanged(editor({ selection: { startLine: 3, endLine: 3, text: "let a = 2;" } }));
  assert.deepEqual(
    calls.map((call) => [call.method, call.params.sequence]),
    [
      ["context.publish", 1],
      ["context.publish", 2],
      ["context.publish", 3],
    ],
  );
  assert.equal(calls[0]?.params.source, SOURCE);
  assert.deepEqual((calls[2]!.params.context as { selection: { text: string } }).selection.text, "let a = 2;");
  assert.deepEqual(statuses.at(-1), { kind: "sharing", location: "src/app.ts:3", secretSkipped: false });
});

test("leaving the folder, pausing and disposing clear what was shared; paused editors send nothing", async () => {
  const { companion, calls, statuses } = harness();
  await companion.onEditorChanged(editor());
  await companion.onEditorChanged({ trusted: true, openTabs: [] });
  assert.deepEqual(calls.map((call) => call.method), ["context.publish", "context.clear"]);
  assert.equal(calls[1]?.params.workspace, FOLDER);
  assert.equal(calls[1]?.params.sequence, 2);

  await companion.onEditorChanged(editor());
  await companion.pause();
  assert.deepEqual(calls.slice(2).map((call) => call.method), ["context.publish", "context.clear"]);
  assert.deepEqual(statuses.at(-1), { kind: "paused" });
  await companion.onEditorChanged(editor({ selection: { startLine: 1, endLine: 1, text: "other" } }));
  assert.equal(calls.length, 4, "nothing is published while paused");

  await companion.resume(editor());
  assert.equal(calls.at(-1)?.method, "context.publish");
  await companion.dispose();
  assert.equal(calls.at(-1)?.method, "context.clear");
  // Sequences only grow, across publishes and clears.
  const sequences = calls.map((call) => call.params.sequence as number);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
});

test("switching to another folder clears the old one first", async () => {
  const { companion, calls } = harness();
  await companion.onEditorChanged(editor());
  await companion.onEditorChanged(
    editor({ fsPath: "/Users/me/second/a.ts", folder: { scheme: "file", fsPath: "/Users/me/second" } }),
  );
  assert.deepEqual(
    calls.map((call) => [call.method, call.params.workspace]),
    [
      ["context.publish", FOLDER],
      ["context.clear", FOLDER],
      ["context.publish", "/Users/me/second"],
    ],
  );
});

test("automatic sharing off: nothing is published", async () => {
  const { companion, calls, statuses } = harness({ share: false });
  await companion.onEditorChanged(editor());
  assert.equal(calls.length, 0);
  assert.deepEqual(statuses.at(-1), { kind: "off" });
});

test("bridge failures become a status and are not retried", async () => {
  const { companion, calls, statuses, answers } = harness();
  answers.fail.set("context.publish", { code: "not_running", message: "Orvlet is not running." });
  await companion.onEditorChanged(editor());
  assert.equal(calls.length, 1);
  assert.deepEqual(statuses.at(-1), { kind: "not_connected", message: "Orvlet is not running." });
  answers.fail.set("context.publish", { code: "not_found", message: "Open this folder as a project in Orvlet first." });
  await companion.onEditorChanged(editor({ selection: { startLine: 2, endLine: 2, text: "b" } }));
  assert.deepEqual(statuses.at(-1), { kind: "no_project" });
  answers.fail.set("context.publish", { code: "refused", message: "The selection is in a file that may contain secrets." });
  await companion.onEditorChanged(editor({ selection: { startLine: 3, endLine: 3, text: "c" } }));
  assert.deepEqual(statuses.at(-1), { kind: "refused", message: "The selection is in a file that may contain secrets." });
  assert.equal(calls.length, 3);
});

test("ask about selection, new task: tasks.start with the context, waiting for the confirmation", async () => {
  const { companion, calls, infos, answers } = harness();
  answers.pick = { kind: "new" };
  answers.mode = "plan";
  answers.openAfter = true;
  await companion.askAboutSelection(editor());
  assert.deepEqual(calls.map((call) => call.method), ["context.publish", "tasks.list", "tasks.start", "tasks.open"]);
  const start = calls[2];
  assert.equal(start?.timeoutMs, 80_000);
  assert.deepEqual(start?.params, {
    workspace: FOLDER,
    prompt: "What does this do?",
    mode: "plan",
    context: {
      app: "Visual Studio Code",
      activeFile: "src/app.ts",
      selection: { path: "src/app.ts", startLine: 12, endLine: 20, text: "const answer = 42;" },
      openFiles: [],
    },
  });
  assert.deepEqual(calls[3]?.params, { taskId: "task-new" });
  assert.deepEqual(infos, ["Orvlet started the task."]);
});

test("ask about selection: a declined start is reported and nothing else happens", async () => {
  const { companion, calls, infos, errors, answers } = harness();
  answers.pick = { kind: "new" };
  answers.fail.set("tasks.start", {
    code: "refused",
    message: "The user did not start the task in Orvlet. Nothing was started.",
  });
  await companion.askAboutSelection(editor());
  assert.deepEqual(calls.map((call) => call.method), ["context.publish", "tasks.list", "tasks.start"]);
  assert.deepEqual(infos, ["The user did not start the task in Orvlet. Nothing was started."]);
  assert.deepEqual(errors, []);
});

test("ask about selection, existing task: tasks.send with the context (Send sheet in Orvlet)", async () => {
  const { companion, calls, answers } = harness();
  answers.pick = { kind: "task", task: TASK };
  await companion.askAboutSelection(editor());
  assert.deepEqual(calls.map((call) => call.method), ["context.publish", "tasks.list", "tasks.send"]);
  assert.equal(calls[2]?.params.taskId, "task-1");
  assert.equal(calls[2]?.params.text, "What does this do?");
  assert.equal(calls[2]?.timeoutMs, 80_000);
});

test("ask about selection: cancelled pickers and unusable editors send no task request", async () => {
  const cancelled = harness();
  cancelled.answers.pick = undefined;
  await cancelled.companion.askAboutSelection(editor());
  assert.deepEqual(cancelled.calls.map((call) => call.method), ["context.publish", "tasks.list"]);

  const noEditor = harness();
  await noEditor.companion.askAboutSelection({ trusted: true, openTabs: [] });
  assert.equal(noEditor.calls.length, 0);
  assert.equal(noEditor.errors.length, 1);

  const noProject = harness();
  noProject.answers.fail.set("context.publish", { code: "not_found", message: "Open this folder as a project in Orvlet first." });
  await noProject.companion.askAboutSelection(editor());
  assert.deepEqual(noProject.calls.map((call) => call.method), ["context.publish"]);
  assert.deepEqual(noProject.errors, ["Open this folder as a project in Orvlet first."]);
});

test("open task: lists the folder's tasks and opens the chosen one", async () => {
  const { companion, calls, answers } = harness();
  answers.pick = { kind: "task", task: TASK };
  await companion.openTask(editor());
  assert.deepEqual(
    calls.map((call) => [call.method, call.params]),
    [
      ["tasks.list", { workspace: FOLDER }],
      ["tasks.open", { taskId: "task-1" }],
    ],
  );
  const everywhere = harness();
  everywhere.answers.pick = undefined;
  await everywhere.companion.openTask({ trusted: true, openTabs: [] });
  assert.deepEqual(everywhere.calls.map((call) => [call.method, call.params]), [["tasks.list", {}]]);
});


test("review task diff selects a local task and opens the bounded diff document", async () => {
  const { companion, calls, errors, diffs, diffTaskIds, answers } = harness();
  answers.pick = { kind: "task", task: TASK };
  await companion.reviewTaskDiff(editor());
  assert.deepEqual(diffTaskIds, [TASK.taskId], "the document is opened for the chosen task");
  assert.deepEqual(calls.map((call) => [call.method, call.params]), [
    ["tasks.list", { workspace: FOLDER }],
    ["tasks.diff", { taskId: TASK.taskId, workspace: FOLDER }],
  ]);
  assert.deepEqual(errors, []);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]?.language, "diff");
  assert.match(diffs[0]?.content ?? "", /diff -- src\/app\.ts/);
});

test("review task diff does not open a document when the workspace is untrusted or the picker is cancelled", async () => {
  const untrusted = harness();
  await untrusted.companion.reviewTaskDiff({ ...editor(), trusted: false });
  assert.deepEqual(untrusted.calls, []);
  assert.deepEqual(untrusted.errors, ["Trust this workspace before reviewing an Orvlet task diff."]);

  const cancelled = harness();
  await cancelled.companion.reviewTaskDiff(editor());
  assert.deepEqual(cancelled.calls.map((call) => call.method), ["tasks.list"]);
  assert.deepEqual(cancelled.diffs, []);
});
