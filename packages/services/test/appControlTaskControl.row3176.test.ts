// Run with: pnpm exec tsx --test packages/services/test/appControlTaskControl.row3176.test.ts
// Row 3176: search and interrupt tools (specs/app-control-tools.md, "Task-control tools").
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta, OrvletWorkspaceRef } from "@orvlet/shared";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";

const LOCAL = "/Users/me/projects/orvlet";
const REMOTE_ID = "remote:ssh:build-host:/Users/me/projects/orvlet";
const local: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceKey: LOCAL };
const remote: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, workspaceKey: REMOTE_ID };

const meta = (taskId: string, extra: Partial<OrvletTaskMeta> = {}) =>
  ({ taskId, title: `Task ${taskId}`, workspacePath: LOCAL, updatedAt: 1, ...extra }) as OrvletTaskMeta;

function setup(withSnapshots = true) {
  const stops: unknown[] = [];
  const open = [meta("a", { title: "Fix login" }), meta("b", { gitBranch: "feature/search-box" }), meta("c"), meta("me")];
  const service = {
    listTasks: async () => open,
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [meta("old", { title: "Old login work" })],
    stopGeneration: async (input: unknown) => void stops.push(input),
    ...(withSnapshots
      ? {
          getTaskSnapshot: async (input: { taskId: string }) =>
            ({ messages: [{ role: "user", content: input.taskId === "c" ? "please rotate the Needle key" : "hello" }] }) as never,
        }
      : {}),
  } as unknown as AppControlTaskService;
  const appControl = createAppControlHost({ tasks: () => service, emit: () => undefined, answerTimeoutMs: 20 });
  return { appControl, stops };
}

test("search matches title, branch and recent message text in this workspace only", async () => {
  const { appControl } = setup();
  const run = async (query: string, workspace = local, includeArchived?: boolean) => {
    const result = await appControl.handle({
      workspace,
      sessionId: "me",
      operation: { kind: "search_tasks", query, ...(includeArchived ? { includeArchived } : {}) },
    });
    assert.equal(result.ok, true);
    return result.ok ? (result.tasks ?? []).map((task) => task.taskId) : [];
  };
  assert.deepEqual(await run("login"), ["a"]);
  assert.deepEqual(await run("login", local, true), ["a", "old"].sort());
  assert.deepEqual(await run("search-box"), ["b"]);
  assert.deepEqual(await run("needle"), ["c"]);
  assert.deepEqual(await run("login", remote), []);
});

test("interrupt stops another live task, refuses itself, archived and unknown tasks", async () => {
  const { appControl, stops } = setup();
  const interrupt = (taskId: string) =>
    appControl.handle({ workspace: local, sessionId: "me", operation: { kind: "interrupt_task", taskId } });
  assert.equal((await interrupt("a")).ok, true);
  assert.deepEqual(stops, [{ taskId: "a", workspacePath: LOCAL }]);
  for (const taskId of ["me", "old", "missing"]) {
    const result = await interrupt(taskId);
    assert.equal(result.ok, false, taskId);
  }
  assert.equal(stops.length, 1);
  const other = await appControl.handle({ workspace: remote, sessionId: "me", operation: { kind: "interrupt_task", taskId: "a" } });
  assert.equal(other.ok, false);
});

// Row 3176 (reading pending approvals and questions): a summary shows what the task waits on from
// its user — the kind and, when the sessions index carried one, the tool — and nothing else
// (specs/app-control-tools.md, "Task-control tools").
test("task summaries carry the pending approval or question from the task meta", async () => {
  const open = [
    meta("a", { title: "Fix login", pendingInteraction: { interactionId: "i1", kind: "permission", toolName: "Bash" } }),
    meta("q", { pendingInteraction: { interactionId: "i2", kind: "userInput" } }),
    meta("me"),
  ];
  const service = {
    listTasks: async () => open,
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
  } as unknown as AppControlTaskService;
  const appControl = createAppControlHost({ tasks: () => service, emit: () => undefined, answerTimeoutMs: 20 });
  const listed = await appControl.handle({ workspace: local, sessionId: "me", operation: { kind: "list_tasks" } });
  assert.equal(listed.ok, true);
  const byId = new Map((listed.ok ? (listed.tasks ?? []) : []).map((task) => [task.taskId, task]));
  assert.deepEqual(byId.get("a")?.pending, { kind: "permission", toolName: "Bash" });
  assert.deepEqual(byId.get("q")?.pending, { kind: "userInput" });
  assert.equal(byId.get("me") !== undefined && "pending" in byId.get("me")!, false, "a waiting-free task says nothing");
  const searched = await appControl.handle({ workspace: local, sessionId: "me", operation: { kind: "search_tasks", query: "login" } });
  assert.deepEqual(searched.ok ? searched.tasks?.[0]?.pending : undefined, { kind: "permission", toolName: "Bash" });
});

// Row 3176 (`app_set_task_config`): the task's own config options are the ceiling; a change only
// goes through the task service after the ceiling check, and the answer reads back what the task
// has now (specs/app-control-tools.md, "Task-control tools").
function configSetup(options: { withMethods?: boolean; thoughtLevels?: string[] | undefined; modeNow?: string } = {}) {
  const withMethods = options.withMethods !== false;
  const modelCalls: unknown[] = [];
  const configCalls: unknown[] = [];
  const modelOption = {
    id: "model",
    name: "Model",
    type: "select" as const,
    currentValue: "anthropic/claude-old",
    options: [
      {
        value: "anthropic/claude-old",
        name: "Claude Old",
        modelProviderId: "anthropic",
        ...(options.thoughtLevels === undefined ? {} : { modelThoughtLevels: options.thoughtLevels }),
      },
      { value: "openai/gpt-now", name: "GPT Now", modelProviderId: "openai", modelThoughtLevels: ["low"] },
    ],
  };
  const modeOptionOf = (current: string) => ({
    id: "mode",
    name: "Mode",
    type: "select" as const,
    currentValue: current,
    options: [
      { value: "plan", name: "Plan" },
      { value: "edit", name: "Ask before changes" },
    ],
  });
  let modeNow = options.modeNow ?? "plan";
  const open = [meta("a", { title: "Fix login" }), meta("me")];
  const service = {
    listTasks: async () => open,
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [meta("old", { archived: true })],
    ...(withMethods
      ? {
          getTaskConfigOptions: async () => [modelOption, modeOptionOf(modeNow)],
          setModel: async (input: { modelSelection: unknown }) => {
            modelCalls.push(input);
            return [modelOption, modeOptionOf(modeNow)];
          },
          getTaskModelSelection: async () => ({ providerId: "anthropic", modelId: "claude-new", options: { reasoningLevel: "high" } }),
          setConfigOption: async (input: { value: string }) => {
            configCalls.push(input);
            modeNow = input.value;
            return [modelOption, modeOptionOf(modeNow)];
          },
        }
      : {}),
  } as unknown as AppControlTaskService;
  const appControl = createAppControlHost({ tasks: () => service, emit: () => undefined, answerTimeoutMs: 20 });
  const rawHandle = appControl.handle.bind(appControl);
  appControl.handle = (request) => rawHandle({ callerPolicy: { models: [
    { providerId: "anthropic", modelId: "claude-old", reasoningLevels: ["low", "high"] },
    { providerId: "openai", modelId: "gpt-now", reasoningLevels: ["low", "high"] },
  ], modes: ["plan", "build", "edit", "autoEdit", "auto", "yolo", "turbo"] }, ...request });
  return { appControl, rawHandle, modelCalls, configCalls };
}

test("set_task_config changes a model the task offers and reports what it has now", async () => {
  const { appControl, modelCalls } = configSetup({ thoughtLevels: ["low", "high"] });
  const result = await appControl.handle({
    workspace: local,
    sessionId: "me",
    operation: { kind: "set_task_config", taskId: "a", model: { providerId: "anthropic", modelId: "claude-old", reasoningLevel: "high" } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(modelCalls, [
    {
      taskId: "a",
      traceId: "session-a",
      modelSelection: { providerId: "anthropic", modelId: "claude-old", options: { reasoningLevel: "high" } },
    },
  ]);
  assert.deepEqual(result.ok ? result.taskModel : undefined, { providerId: "anthropic", modelId: "claude-new", reasoningLevel: "high" });
  assert.match(result.ok ? result.message : "", /claude-new/u);
});

test("set_task_config refuses models and levels the task does not offer, before anything changes", async () => {
  const { appControl, modelCalls } = configSetup({ thoughtLevels: ["low"] });
  const refused = (model: { providerId: string; modelId: string; reasoningLevel?: string }) =>
    appControl.handle({ workspace: local, sessionId: "me", operation: { kind: "set_task_config", taskId: "a", model } });
  assert.equal((await refused({ providerId: "mistral", modelId: "m" })).ok, false, "provider the task never lists");
  assert.equal((await refused({ providerId: "anthropic", modelId: "claude-missing" })).ok, false, "model the task never lists");
  assert.equal((await refused({ providerId: "openai", modelId: "gpt-now", reasoningLevel: "high" })).ok, false, "level outside the model's list");
  assert.equal((await refused({ providerId: "anthropic", modelId: "claude-old", reasoningLevel: "high" })).ok, false, "unknown levels accept none");
  assert.equal(modelCalls.length, 0, "nothing was applied");
  // A level the model does offer passes.
  assert.equal((await refused({ providerId: "openai", modelId: "gpt-now", reasoningLevel: "low" })).ok, true);
});

test("set_task_config changes only modes the task offers and reads the mode back", async () => {
  const { appControl, configCalls } = configSetup();
  const change = (mode: string) =>
    appControl.handle({ workspace: local, sessionId: "me", operation: { kind: "set_task_config", taskId: "a", mode } } as never);
  const refused = await change("yolo");
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /does not offer the permission mode "yolo"/u);
  const applied = await change("edit");
  assert.equal(applied.ok, true);
  assert.deepEqual(configCalls, [{ taskId: "a", traceId: "session-a", configId: "mode", value: "edit" }]);
  assert.equal(applied.ok ? applied.taskMode : undefined, "edit");
});

test("set_task_config refuses itself, archived and unknown tasks, and needs the service methods", async () => {
  const { appControl } = configSetup();
  const change = (taskId: string, workspace = local) =>
    appControl.handle({ workspace, sessionId: "me", operation: { kind: "set_task_config", taskId, mode: "plan" } });
  for (const [taskId, workspace] of [
    ["me", local],
    ["old", local],
    ["missing", local],
    ["a", remote],
  ] as const) {
    const result = await change(taskId, workspace);
    assert.equal(result.ok, false, `${taskId} via ${workspace.workspaceKey}`);
  }
  const bare = configSetup({ withMethods: false });
  const unavailable = await bare.appControl.handle({
    workspace: local,
    sessionId: "me",
    operation: { kind: "set_task_config", taskId: "a", mode: "plan" },
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.ok ? "" : unavailable.code, "unavailable");
});

test("review: trusted narrow caller ceiling intersects broad target before any config write", async () => {
  const { appControl, modelCalls, configCalls } = configSetup({ thoughtLevels: ["low", "high"] });
  const callerPolicy = { models: [{ providerId: "anthropic", modelId: "claude-old", reasoningLevels: ["low"] }], modes: ["plan"] };
  for (const operation of [
    { kind: "set_task_config", taskId: "a", model: { providerId: "openai", modelId: "gpt-now" } },
    { kind: "set_task_config", taskId: "a", model: { providerId: "anthropic", modelId: "claude-old", reasoningLevel: "high" } },
    { kind: "set_task_config", taskId: "a", mode: "edit" },
  ]) {
    const result = await appControl.handle({ workspace: local, sessionId: "me", operation, callerPolicy } as never);
    assert.equal(result.ok, false);
  }
  assert.equal(modelCalls.length, 0); assert.equal(configCalls.length, 0);
});

test("review: valid model plus invalid mode refuses the whole request with zero setters", async () => {
  const { appControl, modelCalls, configCalls } = configSetup({ thoughtLevels: ["high"] });
  const result = await appControl.handle({ workspace: local, sessionId: "me", callerPolicy: { models: [{ providerId: "anthropic", modelId: "claude-old", reasoningLevels: ["high"] }], modes: ["plan", "edit", "yolo"] }, operation: { kind: "set_task_config", taskId: "a", model: { providerId: "anthropic", modelId: "claude-old" }, mode: "yolo" } } as never);
  assert.equal(result.ok, false); assert.equal(modelCalls.length, 0); assert.equal(configCalls.length, 0);
});


test("review: absent trusted caller policy fails closed even when the target offers the model", async () => {
  const h = configSetup();
  const result = await h.rawHandle({ workspace: local, sessionId: "me", operation: { kind: "set_task_config", taskId: "a", mode: "plan" } });
  assert.equal(result.ok, false); assert.equal(h.modelCalls.length, 0); assert.equal(h.configCalls.length, 0);
});
