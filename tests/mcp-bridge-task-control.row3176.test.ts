// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/mcp-bridge-task-control.row3176.test.ts
// Controlling a task from another app (ledger row 3176; specs/mcp-server-mode.md, "Controlling a
// task from another app"): `orvlet mcp serve` may now name tasks.search, tasks.interrupt,
// tasks.update, tasks.setConfig and tasks.queue. Main merges `tasks.search` across the open windows
// and collapses duplicates; the reads go straight to the task's window and the writes show one sheet
// there, and only after the user's answer let
// that window run its own Stop, task-menu, composer-config or queue-panel operation. Confirmations count together with task starts and
// messages (one per connection, three in total). The in-process access-mode path (row 3061) is
// unchanged and is covered by specs/remote-mcp-access-modes.md's own tests.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { McpBridgeController, type McpBridgeTaskControlConfirmation } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { McpBridgeRequestError } from "../packages/desktop/src/main/mcpBridge/mcpBridgeServer.ts";
import { describeMcpBridgeControlSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import {
  MCP_BRIDGE_WINDOW_ONLY_METHODS,
  mcpBridgeParamsSchemas,
  mcpBridgeResultSchemas,
  type McpBridgeWindowRequest,
} from "../packages/shared/src/mcp-bridge.ts";
import { callMcpBridge, McpBridgeClientError } from "../packages/shared/src/mcp-bridge-client.ts";
import { buildMcpBridgeTasks, searchMcpBridgeTasks } from "../packages/ui/src/mcp-bridge/mcpBridgeProjection.ts";
import type { AgentManagerEntry, AgentManagerGroup } from "../packages/ui/src/agent-manager/agentManagerModel.ts";

const WORKSPACE = "/work/app";
const CLIENT = { name: "Test Client", version: "1.0.0" };

interface FakeTask {
  workspace?: string;
  taskId: string;
  title: string;
  project: string;
  branch?: string;
}

interface BridgeHarness {
  bridgeFile: string;
  asked: Array<{ windowId: number; request: McpBridgeWindowRequest }>;
  sheets: McpBridgeTaskControlConfirmation[];
  controller: McpBridgeController;
}

async function harness(
  t: TestContext,
  windows: Record<number, FakeTask[]>,
  controlAnswer: (request: McpBridgeTaskControlConfirmation) => Promise<boolean> = async () => true,
): Promise<BridgeHarness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-task-control-bridge-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const asked: Array<{ windowId: number; request: McpBridgeWindowRequest }> = [];
  const sheets: McpBridgeTaskControlConfirmation[] = [];
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  const rows = (windowId: number) =>
    windows[windowId]!.map((task) => ({
      taskId: task.taskId,
      title: task.title,
      project: task.project,
      workspace: task.workspace ?? WORKSPACE,
      remote: false,
      status: "done" as const,
      since: 1,
      ...(task.branch ? { branch: task.branch } : {}),
    }));
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => Object.keys(windows).map(Number),
    send: (windowId, request) => {
      asked.push({ windowId, request });
      setImmediate(() => {
        const params = request.params as {
          taskId?: string;
          query?: string;
          limit?: number;
          title?: string;
          pinned?: boolean;
          archived?: boolean;
          model?: { providerId: string; modelId: string; reasoningLevel?: string };
          mode?: string;
          action?: string;
        };
        const resolve = (ok: true, result: unknown) => relay.resolve(windowId, { requestId: request.requestId, ok, result } as never);
        const reject = (code: string, message: string) =>
          relay.resolve(windowId, { requestId: request.requestId, ok: false, error: { code, message } } as never);
        const own = params.taskId === undefined ? undefined : windows[windowId]!.find((task) => task.taskId === params.taskId);
        switch (request.method) {
          case "tasks.list":
            resolve(true, { tasks: rows(windowId) });
            return;
          case "tasks.search": {
            const needle = String(params.query).toLowerCase();
            const hits = rows(windowId).filter((task) =>
              [task.title, task.project, task.branch].some((value) => value !== undefined && value.toLowerCase().includes(needle)),
            );
            resolve(true, { tasks: hits.slice(0, params.limit ?? 50) });
            return;
          }
          case "tasks.move":
            if (!own) return reject("not_found", "No open Orvlet window has this task.");
            resolve(true, { taskId: own.taskId, workspacePath: String(params.workspace) });
            return;
          case "tasks.interrupt":
            if (!own) return reject("not_found", "No open Orvlet window has this task.");
            resolve(true, { taskId: own.taskId, interrupted: true });
            return;
          case "tasks.update":
            if (!own) return reject("not_found", "No open Orvlet window has this task.");
            resolve(true, {
              taskId: own.taskId,
              ...(params.title !== undefined ? { title: params.title } : {}),
              ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
              ...(params.archived !== undefined ? { archived: params.archived } : {}),
            });
            return;
          case "tasks.setConfig":
            if (!own) return reject("not_found", "No open Orvlet window has this task.");
            // The fake reads back exactly what it was asked to set, like the worker does.
            resolve(true, {
              taskId: own.taskId,
              ...(params.model !== undefined ? { model: { providerId: params.model.providerId, modelId: params.model.modelId } } : {}),
              ...(params.mode !== undefined ? { mode: params.mode } : {}),
            });
            return;
          case "tasks.queue": {
            if (!own) return reject("not_found", "No open Orvlet window has this task.");
            if (params.action === "list") {
              resolve(true, {
                taskId: own.taskId,
                action: "list",
                total: 2,
                messages: [
                  { queueItemId: "q-1", text: "also run the lint", kind: "sendText" },
                  { queueItemId: "q-2", text: "and commit", kind: "sendText" },
                ],
              });
              return;
            }
            // Like the worker: an unnamed mode answers as send, and the queue ends up empty.
            resolve(true, {
              taskId: own.taskId,
              action: "drain",
              mode: params.mode ?? "send",
              total: 0,
              drained: 2,
            });
            return;
          }
          default:
            reject("invalid_request", "The fake window does not answer this method.");
        }
      });
      return true;
    },
    timeoutMs: 3_000,
  });
  const controller = new McpBridgeController({
    storePath: join(base, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => undefined, warn: () => undefined },
    onStateChanged: () => undefined,
    resolveSnippet: async () => ({ error: "none" }),
    confirmStart: async () => false,
    confirmTaskControl: async (windowId, request, signal) => {
      void windowId;
      void signal;
      sheets.push(request);
      return controlAnswer(request);
    },
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return { bridgeFile: paths.bridgeFile, asked, sheets, controller };
}

const client = (method: Parameters<typeof callMcpBridge>[0], params: never, bridgeFile: string) =>
  callMcpBridge(method, params, { bridgeFilePath: bridgeFile, client: CLIENT });

const rejection = async (work: Promise<unknown>): Promise<McpBridgeClientError> => {
  try {
    await work;
  } catch (error) {
    return error as McpBridgeClientError;
  }
  assert.fail("the call was expected to fail");
};

test("the socket may name the control methods; the two writes ask the user first, then reach the task's window", async (t) => {
  const h = await harness(t, { 1: [], 2: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] });

  const stopped = await client("tasks.interrupt", { taskId: "task-1" } as never, h.bridgeFile);
  assert.deepEqual(stopped, { taskId: "task-1", interrupted: true });
  assert.deepEqual(h.sheets.at(-1), {
    client: CLIENT,
    taskTitle: "Fix the tests",
    projectName: "app",
    action: "interrupt",
  });
  assert.ok(
    h.asked.some(({ windowId, request }) => windowId === 2 && request.method === "tasks.interrupt"),
    "the window that lists the task ran the Stop",
  );

  const renamed = await client("tasks.update", { taskId: "task-1", title: "Fix the flaky tests", pinned: true } as never, h.bridgeFile);
  assert.deepEqual(renamed, { taskId: "task-1", title: "Fix the flaky tests", pinned: true });
  assert.deepEqual(h.sheets.at(-1)?.update, { title: "Fix the flaky tests", pinned: true });
});

test("tasks.setConfig asks with a config sheet, then answers with what the task has now", async (t) => {
  const h = await harness(t, { 1: [], 2: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] });

  const changed = await client(
    "tasks.setConfig",
    { taskId: "task-1", model: { providerId: "anthropic", modelId: "claude-sonnet", reasoningLevel: "high" }, mode: "plan" } as never,
    h.bridgeFile,
  );
  assert.deepEqual(changed, { taskId: "task-1", model: { providerId: "anthropic", modelId: "claude-sonnet" }, mode: "plan" });
  assert.deepEqual(h.sheets.at(-1), {
    client: CLIENT,
    taskTitle: "Fix the tests",
    projectName: "app",
    action: "config",
    config: { model: { providerId: "anthropic", modelId: "claude-sonnet", reasoningLevel: "high" }, mode: "plan" },
  });
  assert.ok(
    h.asked.some(({ windowId, request }) => windowId === 2 && request.method === "tasks.setConfig"),
    "the window that lists the task ran the change",
  );

  // A mode-only change carries no model in either the sheet or the answer.
  const modeOnly = await client("tasks.setConfig", { taskId: "task-1", mode: "build" } as never, h.bridgeFile);
  assert.deepEqual(modeOnly, { taskId: "task-1", mode: "build" });
  assert.deepEqual(h.sheets.at(-1)?.config, { mode: "build" });
});

test("a declined control answers refused with the spec's message and never reaches the window", async (t) => {
  const h = await harness(t, { 1: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] }, async () => false);
  const error = await rejection(client("tasks.update", { taskId: "task-1", archived: true } as never, h.bridgeFile));
  assert.equal(error.code, "refused");
  assert.match(error.message, /The user did not allow it in Orvlet\. Nothing was changed\./u);
  assert.equal(h.asked.some(({ request }) => request.method === "tasks.update"), false, "the window was never asked");
});

test("a declined config change never reaches the window either", async (t) => {
  const h = await harness(t, { 1: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] }, async () => false);
  const error = await rejection(client("tasks.setConfig", { taskId: "task-1", mode: "yolo" } as never, h.bridgeFile));
  assert.equal(error.code, "refused");
  assert.equal(h.sheets.at(-1)?.action, "config");
  assert.equal(h.asked.some(({ request }) => request.method === "tasks.setConfig"), false, "the window was never asked");
});

test("tasks.queue lists the queue without a sheet; a drain asks first, both modes", async (t) => {
  const h = await harness(t, { 1: [], 2: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] });

  const listed = await client("tasks.queue", { taskId: "task-1", action: "list" } as never, h.bridgeFile);
  assert.deepEqual(listed, {
    taskId: "task-1",
    action: "list",
    total: 2,
    messages: [
      { queueItemId: "q-1", text: "also run the lint", kind: "sendText" },
      { queueItemId: "q-2", text: "and commit", kind: "sendText" },
    ],
  });
  assert.equal(h.sheets.length, 0, "a queue list is a read: no sheet");
  assert.ok(
    h.asked.some(({ windowId, request }) => windowId === 2 && request.method === "tasks.queue"),
    "the window that lists the task answered",
  );

  const drained = await client("tasks.queue", { taskId: "task-1", action: "drain" } as never, h.bridgeFile);
  assert.deepEqual(drained, { taskId: "task-1", action: "drain", mode: "send", total: 0, drained: 2 });
  assert.deepEqual(h.sheets.at(-1), {
    client: CLIENT,
    taskTitle: "Fix the tests",
    projectName: "app",
    action: "queue",
    queue: { mode: "send" },
  });

  const discarded = await client("tasks.queue", { taskId: "task-1", action: "drain", mode: "discard" } as never, h.bridgeFile);
  assert.deepEqual(discarded, { taskId: "task-1", action: "drain", mode: "discard", total: 0, drained: 2 });
  assert.deepEqual(h.sheets.at(-1)?.queue, { mode: "discard" }, "the sheet names the mode");
});

test("a declined drain never reaches the window, and a queue list of an unknown task is not_found", async (t) => {
  const h = await harness(t, { 1: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] }, async () => false);
  const refused = await rejection(client("tasks.queue", { taskId: "task-1", action: "drain" } as never, h.bridgeFile));
  assert.equal(refused.code, "refused");
  assert.equal(h.sheets.at(-1)?.action, "queue");
  assert.equal(h.asked.some(({ request }) => request.method === "tasks.queue"), false, "the window was never asked");

  const missing = await rejection(client("tasks.queue", { taskId: "absent", action: "list" } as never, h.bridgeFile));
  assert.equal(missing.code, "not_found");
  assert.equal(h.sheets.length, 1, "the read showed no sheet either");
});

test("controlling a task no window lists is a not_found and shows no sheet", async (t) => {
  const h = await harness(t, { 1: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] });
  const error = await rejection(client("tasks.interrupt", { taskId: "nope" } as never, h.bridgeFile));
  assert.equal(error.code, "not_found");
  assert.match(error.message, /No open Orvlet window has this task/u);
  assert.equal(h.sheets.length, 0, "no sheet for a task that does not exist");
});

test("tasks.search merges the windows, collapses duplicates by task id and honours the limit", async (t) => {
  const shared: FakeTask = { taskId: "task-1", title: "Fix the tests", project: "app", branch: "fix/tests" };
  const h = await harness(t, {
    1: [shared],
    2: [shared, { taskId: "task-2", title: "Parser rewrite", project: "backend" }],
  });

  const byTitle = await client("tasks.search", { query: "fix the", limit: 50 } as never, h.bridgeFile);
  assert.deepEqual((byTitle as { tasks: Array<{ taskId: string }> }).tasks.map((task) => task.taskId), ["task-1"], "the duplicate collapses");
  assert.deepEqual((byTitle as { tasks: Array<{ branch?: string }> }).tasks[0]?.branch, "fix/tests", "task rows carry the branch");

  const byBranch = await client("tasks.search", { query: "FIX/TESTS", limit: 50 } as never, h.bridgeFile);
  assert.deepEqual((byBranch as { tasks: Array<{ taskId: string }> }).tasks.map((task) => task.taskId), ["task-1"], "matching is case-insensitive");

  const byProject = await client("tasks.search", { query: "backend", limit: 50 } as never, h.bridgeFile);
  assert.deepEqual((byProject as { tasks: Array<{ taskId: string }> }).tasks.map((task) => task.taskId), ["task-2"]);

  const capped = await client("tasks.search", { query: "e", limit: 1 } as never, h.bridgeFile);
  assert.equal((capped as { tasks: unknown[] }).tasks.length, 1, "the caller's cap applies across windows");
});

test("control confirmations count with starts: a second one on the same connection is busy", async (t) => {
  let release: (confirmed: boolean) => void = () => undefined;
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const h = await harness(t, { 1: [{ taskId: "task-1", title: "Fix the tests", project: "app" }] }, () => gate);

  const first = h.controller.handle("tasks.interrupt", { taskId: "task-1" }, CLIENT, new AbortController().signal, 7);
  for (let waits = 0; h.sheets.length === 0 && waits < 50; waits += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.sheets.length, 1, "the sheet is open");

  const second = await rejection(
    h.controller
      .handle("tasks.update", { taskId: "task-1", pinned: true }, CLIENT, new AbortController().signal, 7)
      .then(() => undefined),
  );
  assert.ok(second instanceof McpBridgeRequestError);
  assert.equal((second as unknown as { error: { code: string } }).error.code, "busy");

  release(true);
  assert.deepEqual(await first, { taskId: "task-1", interrupted: true });
});

test("the window-only list gave up the two control methods and kept the automations", () => {
  assert.deepEqual([...MCP_BRIDGE_WINDOW_ONLY_METHODS].sort(), ["automations.list", "automations.manage", "shortcuts.matchOrigin", "shortcuts.newTask"]);
  assert.ok(mcpBridgeParamsSchemas["tasks.search"].safeParse({ query: "  fix  " }).success);
  assert.equal(mcpBridgeParamsSchemas["tasks.search"].safeParse({ query: "  " }).success, false, "a blank query is refused");
  assert.equal(mcpBridgeParamsSchemas["tasks.search"].safeParse({ query: "x".repeat(201) }).success, false);
  assert.equal(mcpBridgeParamsSchemas["tasks.update"].safeParse({ taskId: "t" }).success, false, "an update must name something");
  assert.ok(mcpBridgeParamsSchemas["tasks.update"].safeParse({ taskId: "t", pinned: false }).success);
  assert.equal(mcpBridgeParamsSchemas["tasks.setConfig"].safeParse({ taskId: "t" }).success, false, "a config change must name something");
  assert.ok(mcpBridgeParamsSchemas["tasks.setConfig"].safeParse({ taskId: "t", mode: "plan" }).success);
  assert.ok(mcpBridgeParamsSchemas["tasks.setConfig"].safeParse({ taskId: "t", model: { providerId: "p", modelId: "m" } }).success);
  assert.equal(mcpBridgeParamsSchemas["tasks.setConfig"].safeParse({ taskId: "t", mode: "danger" }).success, false, "only real task modes");
  assert.equal(
    mcpBridgeParamsSchemas["tasks.setConfig"].safeParse({ taskId: "t", model: { providerId: "p", modelId: "m", extra: 1 } }).success,
    false,
    "the model object is strict",
  );
  assert.ok(mcpBridgeResultSchemas["tasks.search"].safeParse({ tasks: [] }).success);
  assert.ok(mcpBridgeResultSchemas["tasks.setConfig"].safeParse({ taskId: "t", mode: "plan" }).success);
  assert.equal(mcpBridgeResultSchemas["tasks.setConfig"].safeParse({ taskId: "t", mode: "danger" }).success, false);
  assert.ok(mcpBridgeParamsSchemas["tasks.queue"].safeParse({ taskId: "t", action: "list" }).success);
  assert.ok(mcpBridgeParamsSchemas["tasks.queue"].safeParse({ taskId: "t", action: "drain", mode: "discard" }).success);
  assert.equal(mcpBridgeParamsSchemas["tasks.queue"].safeParse({ taskId: "t" }).success, false, "the action is required");
  assert.equal(
    mcpBridgeParamsSchemas["tasks.queue"].safeParse({ taskId: "t", action: "drain", mode: "explode" }).success,
    false,
    "only send or discard",
  );
  assert.ok(mcpBridgeResultSchemas["tasks.queue"].safeParse({ taskId: "t", action: "list", total: 0 }).success);
  assert.equal(
    mcpBridgeResultSchemas["tasks.queue"].safeParse({
      taskId: "t",
      action: "list",
      total: 21,
      messages: Array.from({ length: 21 }, (_, index) => ({ queueItemId: `q${index}`, text: "x", kind: "sendText" })),
    }).success,
    false,
    "the list is capped at 20",
  );
  assert.equal(
    mcpBridgeResultSchemas["tasks.queue"].safeParse({ taskId: "t", action: "list", total: 1, messages: [{ queueItemId: "q", text: "x", kind: "unknown" }] }).success,
    false,
    "only the queue's own kinds",
  );
});

test("the sheet says what the client wants and exactly what would change", () => {
  const base = { client: CLIENT, taskTitle: "Fix  the\ntests", projectName: "app" } as const;
  const stop = describeMcpBridgeControlSheet({ ...base, action: "interrupt" });
  assert.match(stop.message, /wants to stop “Fix the tests” in app/u);
  assert.match(stop.detail, /exactly like pressing Stop/u);
  assert.match(stop.detail, /keeps its conversation/u);

  const update = describeMcpBridgeControlSheet({ ...base, action: "update", update: { title: "New name", pinned: false, archived: true } });
  assert.match(update.message, /wants to update “Fix the tests” in app/u);
  assert.match(update.detail, /New title: “New name”/u);
  assert.match(update.detail, /Unpins the task/u);
  assert.match(update.detail, /Archives the task/u);
  assert.match(update.detail, /the run is not affected/u);

  const config = describeMcpBridgeControlSheet({
    ...base,
    action: "config",
    config: { model: { providerId: "anthropic", modelId: "claude-sonnet", reasoningLevel: "high" }, mode: "plan" },
  });
  assert.match(config.message, /wants to change “Fix the tests” in app/u);
  assert.match(config.detail, /New model: “anthropic\/claude-sonnet” \(high\)/u);
  assert.match(config.detail, /New permission mode: “plan”/u);
  assert.match(config.detail, /tool approvals still apply/u);
  const modeOnlySheet = describeMcpBridgeControlSheet({ ...base, action: "config", config: { mode: "build" } });
  assert.equal(/New model/u.test(modeOnlySheet.detail), false, "a mode-only sheet says nothing about the model");

  const queueSend = describeMcpBridgeControlSheet({ ...base, action: "queue", queue: { mode: "send" } });
  assert.match(queueSend.message, /wants to drain the queue of “Fix the tests” in app/u);
  assert.match(queueSend.detail, /like pressing Send now \(Join\)/u);
  assert.match(queueSend.detail, /nothing is deleted/u);
  const queueDiscard = describeMcpBridgeControlSheet({ ...base, action: "queue", queue: { mode: "discard" } });
  assert.match(queueDiscard.message, /wants to drain the queue of “Fix the tests” in app/u);
  assert.match(queueDiscard.detail, /deletes every message/u);
  assert.match(queueDiscard.detail, /None of them is sent/u);
  assert.equal(/Send now/u.test(queueDiscard.detail), false, "a discard sheet says nothing about sending");
});

const entry = (over: Partial<AgentManagerEntry> & { taskId: string }): AgentManagerEntry =>
  ({ title: over.taskId, status: "done", since: 1, workspacePath: WORKSPACE, ...over }) as AgentManagerEntry;
const group = (label: string, entries: AgentManagerEntry[]): AgentManagerGroup => ({
  key: label,
  hostKey: "local",
  label,
  isRemote: false,
  isNoProject: false,
  entries,
});

test("the window answers tasks.search from what it lists: title, project or branch, and the task rows carry the branch", () => {
  const groups = [
    group("app", [entry({ taskId: "t1", title: "Fix the tests", branch: "fix/tests" })]),
    group("backend", [entry({ taskId: "t2", title: "Parser rewrite" })]),
  ];
  assert.equal(buildMcpBridgeTasks(groups, "Untitled")[0]?.branch, "fix/tests");
  assert.deepEqual(searchMcpBridgeTasks(groups, "Untitled", { query: "FIX" }).map((task) => task.taskId), ["t1"]);
  assert.deepEqual(searchMcpBridgeTasks(groups, "Untitled", { query: "rewrite" }).map((task) => task.taskId), ["t2"], "titles match in any group");
  assert.deepEqual(searchMcpBridgeTasks(groups, "Untitled", { query: "fix/tests" }).map((task) => task.taskId), ["t1"]);
  assert.deepEqual(searchMcpBridgeTasks(groups, "Untitled", { query: "backend" }).map((task) => task.taskId), ["t2"], "the project name matches");
  assert.deepEqual(searchMcpBridgeTasks(groups, "Untitled", { query: "e", limit: 1 }).map((task) => task.taskId), ["t1"]);
  assert.deepEqual(
    searchMcpBridgeTasks(groups, "Untitled", { query: "fix", workspace: "/other" }).map((task) => task.taskId),
    [],
    "a workspace that is not listed has no tasks",
  );
});


test("workspace move confirms the exact destination before relaying and a declined move never reaches the window", async (t) => {
  const accepted = await harness(t, { 1: [{ taskId: "a", title: "Task A", project: "Source" }] });
  const result = await callMcpBridge("tasks.move", { taskId: "a", workspace: "/work/destination" }, { bridgeFilePath: accepted.bridgeFile, client: CLIENT });
  assert.equal(result.workspacePath, "/work/destination");
  assert.equal(accepted.asked.find((item) => item.request.method === "tasks.move")?.request.params && (accepted.asked.find((item) => item.request.method === "tasks.move")!.request.params as { sourceWorkspace: string }).sourceWorkspace, WORKSPACE);
  assert.equal(accepted.sheets[0]?.action, "move");
  assert.equal(accepted.sheets[0]?.destinationWorkspace, "/work/destination");
  const sheet = describeMcpBridgeControlSheet(accepted.sheets[0]!);
  assert.match(sheet.message, /Source/u); assert.match(sheet.detail, /\/work\/destination/u);
  const declined = await harness(t, { 1: [{ taskId: "a", title: "Task A", project: "Source" }] }, async () => false);
  await assert.rejects(callMcpBridge("tasks.move", { taskId: "a", workspace: "/work/destination" }, { bridgeFilePath: declined.bridgeFile, client: CLIENT }), /did not allow/u);
  assert.equal(declined.asked.filter((item) => item.request.method === "tasks.move").length, 0);
});


test("moving an id listed under different workspace identities refuses before any sheet", async (t) => {
  const h = await harness(t, {
    1: [{ taskId: "same-id", title: "Local task", project: "Local", workspace: "/work/a" }],
    2: [{ taskId: "same-id", title: "Remote task", project: "Remote", workspace: "remote:docker:one:/work/a" }],
  });
  await assert.rejects(callMcpBridge("tasks.move", { taskId: "same-id", workspace: "/work/b" }, { bridgeFilePath: h.bridgeFile, client: CLIENT }), /ambiguous/u);
  assert.equal(h.sheets.length, 0);
  assert.equal(h.asked.filter((item) => item.request.method === "tasks.move").length, 0);
});


test("move approval pins the exact source filesystem path without trimming it", async (t) => {
  const h = await harness(t, { 1: [{ taskId: "space", title: "Task", project: "Source", workspace: "/work/a " }] });
  await callMcpBridge("tasks.move", { taskId: "space", workspace: "/work/b" }, { bridgeFilePath: h.bridgeFile, client: CLIENT });
  const request = h.asked.find((item) => item.request.method === "tasks.move")!.request;
  assert.equal((request.params as { sourceWorkspace: string }).sourceWorkspace, "/work/a ");
  assert.equal(h.sheets[0]?.sourceWorkspace, "/work/a ");
});

test("review: tag replace and clear-all appear exactly in the confirmation before relay", async (t) => {
  for (const tags of [["release", "two words", "quoted\"tag"], []]) {
    const h = await harness(t, { 1: [{ taskId: "a", title: "Task", project: "Source" }] });
    await callMcpBridge("tasks.update", { taskId: "a", title: "Renamed", tags }, { bridgeFilePath: h.bridgeFile, client: CLIENT });
    assert.deepEqual((h.sheets[0]?.update as any)?.tags, tags);
    const sheet = describeMcpBridgeControlSheet(h.sheets[0]!);
    if (tags.length) for (const tag of tags) assert.ok(sheet.detail.includes(JSON.stringify(tag)));
    else assert.match(sheet.detail, /clear.*all.*tags/iu);
    assert.match(sheet.detail, /Renamed/u);
  }
});


test("review: declined tag replacement and clear-all never reach the task writer", async (t) => {
  for (const tags of [["exact tag"], []]) {
    const h = await harness(t, { 1: [{ taskId: "a", title: "Task", project: "Source" }] }, async () => false);
    await assert.rejects(callMcpBridge("tasks.update", { taskId: "a", tags }, { bridgeFilePath: h.bridgeFile, client: CLIENT }), /did not allow/u);
    assert.deepEqual(h.sheets[0]?.update?.tags, tags);
    assert.equal(h.asked.filter((item) => item.request.method === "tasks.update").length, 0);
  }
});
