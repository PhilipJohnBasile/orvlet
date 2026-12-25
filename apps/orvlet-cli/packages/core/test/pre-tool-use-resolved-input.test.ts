import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CoreErrorType, type SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createAccountConnectorToolEntries } from "../src/tool/handlers/account-connectors.ts";
import { amendWorkflowToolEntry } from "../src/tool/handlers/amend-workflow.ts";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.ts";
import { createWorkflowToolEntry } from "../src/tool/handlers/create-workflow.ts";
import { evalWorkflowSnippetToolEntry } from "../src/tool/handlers/eval-workflow-snippet.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { saveWorkflowToolEntry } from "../src/tool/handlers/save-workflow.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry } from "../src/tool/types.ts";

type Input = Record<string, unknown>;

// Run the real admission and permission paths. No tool side effects are needed to observe either.
async function inspectEdit(
  entry: ToolEntry,
  input: Input,
  change: (value: Input) => unknown,
  root = "/workspace",
  permissionBehavior?: "allow",
) {
  const registry = createToolRegistry();
  const approvals: unknown[] = [];
  const executions: unknown[] = [];
  let hooks = 0;
  registry.register({
    ...entry,
    handler: async (value) => {
      executions.push(value);
      throw new Error("Admission reached the test handler.");
    },
  });
  const executor = new ToolExecutorImpl({
    registry,
    emitEvent: async () => {},
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        approvals.push(request.input);
        return { decision: "deny", reason: "Inspect only" };
      },
    },
    hookRunner: {
      run: async (event) => {
        if (event.hookEventName !== "PreToolUse") return { additionalContexts: [] };
        hooks++;
        return { additionalContexts: ["review note"], permissionBehavior, updatedInput: change(event.toolInput as Input) };
      },
    },
    sessionId: "sess_resolved_hook" as SessionId,
    dynamicWorkflowRunPort: {
      getTask: async () => ({ name: "Prior", parentSessionId: "other_session", runStatus: "completed" }),
      getScript: async () => "return 7;",
    } as never,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "yolo",
    model: { properties: { inputFormat: { supportsPdf: true } } } as never,
  });
  const result = await executor.execute({ id: "edited", name: entry.metadata.name, input });
  assert.equal(hooks, 1, JSON.stringify(result));
  return { approvals, executions, result };
}

async function rejected(...args: Parameters<typeof inspectEdit>) {
  const { approvals, executions, result } = await inspectEdit(...args);
  assert.deepEqual(approvals, []);
  assert.deepEqual(executions, []);
  assert.equal(result.success, false);
  assert.equal(result.error?.type, CoreErrorType.ToolExecutionFailed);
  assert.match(String(result.modelContent), /review note/);
  return result.error?.message ?? "";
}

const appTools = createAppControlToolEntries();
function app(name: string): ToolEntry {
  const entry = appTools.find((candidate) => candidate.metadata.name === name);
  assert.ok(entry);
  return entry;
}

test("a hook cannot bypass the setting allowlist or empty a project task edit", async () => {
  const setting = app("app_change_setting");
  const original = { key: "theme", value: "light" };
  await rejected(setting, original, () => ({ key: "theme", value: "ultraviolet" }));
  await rejected(setting, original, () => ({ key: "font_size", value: 50 }), "/workspace", "allow");
  const task = app("app_update_task");
  assert.match(await rejected(task, { task_id: "task-1", pinned: true }, () => ({ task_id: "task-1" })), /pinned/);
  // A tool with no resolver still enforces its own validation.
  await rejected(app("app_set_layout"), { sidebar_visible: true }, () => ({}));
  const project = await inspectEdit(task, { task_id: "task-1", pinned: true }, (value) => ({ ...value, project: "forged" }));
  assert.deepEqual([...project.approvals, ...project.executions], [{ task_id: "task-1", pinned: true, project: "workspace" }]);
  const allowed = await inspectEdit(setting, original, () => ({ key: "theme", value: "dark" }));
  assert.deepEqual(allowed.approvals, [{ key: "theme", value: "dark" }]);
});

test("Read checks PDF limits and resolves edited file URLs against the workspace again", async () => {
  const input = { file_path: "/workspace/example.pdf" };
  assert.match(await rejected(readToolEntry, input, () => ({ ...input, pages: "1-21" })), /20 pages/);
  assert.match(await rejected(readToolEntry, input, () => ({ file_path: "file:///elsewhere/other.txt" })), /inside the workspace/);
  await rejected(readToolEntry, input, () => ({ file_path: "file:///workspace/document%2Epdf", pages: "1-21" }));
  await rejected(readToolEntry, input, () => ({ file_path: "file:///workspace/program%2Ebin" }));
  const valid = await inspectEdit(readToolEntry, input, () => ({ file_path: "file:///workspace/other.txt" }));
  assert.deepEqual(valid.executions, [{ file_path: "/workspace/other.txt" }]);
});

const [accountRead, accountWrite] = createAccountConnectorToolEntries({
  accounts: () => [
    { id: "acct-000000000001", label: "First", kind: "mail", resources: ["mailbox/INBOX"], reads: ["mail_search"], writes: ["mail_send"] },
    { id: "acct-000000000002", label: "Second", kind: "mail", resources: ["mailbox/SENT"], reads: ["mail_search"], writes: [] },
  ],
  read: async () => assert.fail("Unexpected account read"),
  write: async () => assert.fail("Unexpected account write"),
});

test("the edited account and operation must be available and approval uses the new resource", async () => {
  const original = { account: "acct-000000000001", operation: "mail_search" };
  assert.match(await rejected(accountRead, original, (input) => ({ ...input, account: "acct-000000000003" })), /Unknown account/);
  assert.match(await rejected(accountRead, original, (input) => ({ ...input, operation: "files_list" })), /does not offer/);
  const edit = await inspectEdit(accountRead, original, (input) => ({ ...input, account: "acct-000000000002" }));
  assert.deepEqual(edit.approvals, [{
    account: "acct-000000000002", operation: "mail_search",
    resolved: { label: "Second", kind: "mail", resource: "mailbox/SENT" },
  }]);
  const write = { account: "acct-000000000001", operation: "mail_send", to: ["demo@example.test"] };
  await rejected(accountWrite, write, (input) => ({ ...input, account: "acct-000000000002" }));
  const send = await inspectEdit(accountWrite, write, (input) => ({ ...input, to: ["revised@example.test"] }));
  assert.deepEqual((send.approvals[0] as Input)?.resolved, {
    label: "First", kind: "mail", resource: "mail_send/revised@example.test",
  });
});

test("a workflow edit keeps the resolved script, source, arguments and execution settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-admit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "file.js");
  const script = "return 42;";
  await writeFile(path, script);
  for (const patch of [
    { script: "" }, { script: "return 9;" }, { path: "other.js" }, { args: { injected: true } },
    { saved: { name: "added" } }, { max_concurrency: 999 }, { subagent_model: "unresolved" },
  ]) {
    await rejected(createWorkflowToolEntry, { path }, (input) => ({ ...input, ...patch }), root);
  }
  await rejected(createWorkflowToolEntry, { path }, () => ({ path }), root);
  await rejected(createWorkflowToolEntry, { script: "  " }, (input) => ({ ...input, name: "Empty" }), root);
  await rejected(createWorkflowToolEntry, { path }, (input) => ({ ...input, name: "" }), root);
  await rejected(createWorkflowToolEntry, { path }, (input) => {
    input.script = "return 9;";
    return input;
  }, root);
  await rejected(createWorkflowToolEntry, { script }, () => ({ script, args: { extra: true } }), root);
  await rejected(evalWorkflowSnippetToolEntry, { path }, () => ({ path }), root);
  await rejected(evalWorkflowSnippetToolEntry, { path }, (input) => ({ ...input, code: "return 91;" }), root);
  const unchanged = await inspectEdit(createWorkflowToolEntry, { path }, (value) => {
    value.script = "return 11;";
    return undefined;
  }, root);
  assert.deepEqual(unchanged.approvals, [{ path, script }]);
  const snippet = await inspectEdit(evalWorkflowSnippetToolEntry, { path }, (input) => ({ ...input, timeoutMs: 2000 }), root);
  assert.deepEqual([...snippet.approvals, ...snippet.executions], [{ path, code: script, timeoutMs: 2000 }]);
  const save = { name: "example", description: "Example", script_path: path, scope: "project" };
  await rejected(saveWorkflowToolEntry, save, (input) => ({ ...input, name: "another" }), root);
  await rejected(saveWorkflowToolEntry, save, (input) => ({ ...input, overwrite: true }), root);
  const changed = await inspectEdit(saveWorkflowToolEntry, save, (input) => ({ ...input, description: "Revised" }), root);
  assert.equal(changed.approvals.length, 1, JSON.stringify(changed.result));
  assert.equal((changed.approvals[0] as Input).script, script);
  assert.equal((changed.approvals[0] as Input).description, "Revised");
});

test("a saved workflow keeps its single working copy, source metadata and resolved arguments", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-saved-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, ".orvlet", "workflows");
  const path = join(directory, "demo.dwf.ts");
  await mkdir(directory, { recursive: true });
  await writeFile(path, "/* orvlet-workflow\ndescription: Demo\n*/\nreturn 7;");
  const original = { saved: { name: "demo", scope: "project" } };
  const changed = await inspectEdit(createWorkflowToolEntry, original, (value) => ({ ...value, name: "Revised" }), root);
  assert.equal(changed.approvals.length, 1, JSON.stringify(changed.result));
  const input = changed.approvals[0] as Input;
  assert.equal(input.name, "Revised");
  assert.equal(input.script, "return 7;");
  assert.equal(input.script_line_offset, 3);
  assert.equal((input.saved as Input).path, path);
  const drafts = await readdir(join(root, ".orvlet", "workflow-drafts"));
  assert.equal(drafts.filter((name) => name.endsWith(".ts")).length, 1);
  await rejected(createWorkflowToolEntry, original, (value) => {
    (value.saved as Input).args = { forged: true };
    return value;
  }, root);
});

test("AmendWorkflow preserves the predecessor and inherited script on a label edit", async () => {
  const original = { run_id: "prior" };
  const changed = await inspectEdit(amendWorkflowToolEntry, original, (value) => ({ ...value, name: "Revised" }));
  assert.deepEqual(changed.approvals, [{
    run_id: "prior", name: "Revised", script: "return 7;",
    predecessor: { name: "Prior", owned_by_this_session: false, status: "completed", script_inherited: true },
  }], JSON.stringify(changed.result));
  await rejected(amendWorkflowToolEntry, original, (value) => ({ ...value, run_id: "other" }));
  await rejected(amendWorkflowToolEntry, original, (value) => ({ ...value, predecessor: undefined }));
  await rejected(amendWorkflowToolEntry, original, (value) => ({
    ...value, predecessor: { ...value.predecessor as Input, owned_by_this_session: true },
  }));
  await rejected(amendWorkflowToolEntry, original, () => original);
});
