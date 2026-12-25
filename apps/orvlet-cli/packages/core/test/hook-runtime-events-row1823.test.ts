// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hook-runtime-events-row1823.test.ts
// specs/hooks.md, "Runtime events" (row 1823): the events whose sources live below the runtime:
// ElicitationResult (the MCP elicitation handler), PermissionDenied (the executor when the approval
// reviewer refuses a call) and WorkspaceFolderAdded (the watcher). The real handler, the real tool
// executor and the real watcher run against recording hook runners.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  HookInput,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PluginChangePlan,
  PluginManagerPort,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { createInMemoryHookRunner } from "../src/hooks/runner.ts";
import { RuntimeHookWatchers } from "../src/runtime/helpers/runtime-hook-watchers.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createMcpElicitationHandler } from "../src/tool/executor/mcp-elicitation.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";
import { createPluginManagerToolEntry } from "../src/tool/handlers/plugin-manager.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ExecutableToolCall } from "../src/tool/types.ts";

function recordingRunner(inputs: HookInput[], throwOnRun = false) {
  const runner = createInMemoryHookRunner({});
  runner.register({
    event: "ElicitationResult",
    callback: (input) => {
      inputs.push(input);
      if (throwOnRun) throw new Error("hook exploded");
    },
  });
  runner.register({
    event: "PermissionDenied",
    callback: (input) => {
      inputs.push(input);
    },
  });
  return runner;
}

test("ElicitationResult runs with the action and mode, never the entered values, and cannot delay or break the answer", async () => {
  for (const throwing of [false, true]) {
    const inputs: HookInput[] = [];
    const deps = {
      sessionId: "ses_1",
      turnId: "turn_1",
      getMode: () => "build",
      getWorkingDirectory: () => "/work",
      emitEvent: async (_event: SessionEvent) => undefined,
      hookRunner: recordingRunner(inputs, throwing),
      permissionBroker: {
        requestPermission: async (_request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => ({
          decision: "modify",
          reason: "Form submitted",
          modifiedInput: { action: "accept", content: { party: 4, note: "SECRET-NOTE" } },
        }),
      },
    } as unknown as ToolExecutorDeps;
    const handler = createMcpElicitationHandler(
      deps,
      { id: "call_1", name: "mcp__booking__book", input: {} } as unknown as ExecutableToolCall,
      { traceId: "trace_1", turnId: "turn_1" } as never,
    );
    const answer = await handler({
      serverName: "booking",
      message: "How many?",
      mode: "form",
      requestedSchema: { type: "object", properties: { party: { type: "integer" }, note: { type: "string" } }, required: ["party"] },
      signal: new AbortController().signal,
    } as never);
    assert.equal(answer.action, "accept");
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(inputs.length, 1, `throwing=${throwing}`);
    const hook = inputs[0] as unknown as Record<string, unknown>;
    assert.equal(hook.hookEventName, "ElicitationResult");
    assert.equal(hook.serverName, "booking");
    assert.equal(hook.action, "accept");
    assert.equal(hook.elicitationMode, "form");
    assert.ok(!JSON.stringify(hook).includes("SECRET-NOTE"), "the entered values are not given to the hook");
  }
});

const DIGEST = "a".repeat(64);
function pluginPort(): PluginManagerPort {
  const plan: PluginChangePlan = {
    action: "install",
    plugin: "demo@local",
    noChange: false,
    summary: "install demo@local",
    plugins: [],
    digest: DIGEST,
  } as never;
  return {
    list: async () => ({ installed: [], marketplaces: [] }),
    search: async () => [],
    plan: async () => plan,
    apply: async () => ({ status: "success", message: "applied", diagnostics: [] }),
  };
}

function executorWith(mode: CollaborationMode, answer: PermissionBrokerResult, inputs: HookInput[]) {
  const registry = createToolRegistry();
  registry.register(createPluginManagerToolEntry(pluginPort()));
  return new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => answer },
    hookRunner: recordingRunner(inputs),
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode,
  });
}

test("PermissionDenied runs when the approval reviewer refuses a call, not when the user denies it", async () => {
  const inputs: HookInput[] = [];
  const refused = await executorWith(
    "build",
    {
      decision: "deny",
      reason: "Denied by auto-review (high risk): it conflicts with the task.",
      reviewerDenial: { risk: "high", reason: "it conflicts with the task." },
    } as never,
    inputs,
  ).execute({ id: "call_1", name: "PluginManager", input: { action: "install", plugin: "demo@local" } });
  assert.equal(refused.success, false);
  await new Promise((done) => setTimeout(done, 50));
  const denied = inputs.filter((input) => input.hookEventName === "PermissionDenied") as unknown as Array<Record<string, unknown>>;
  assert.equal(denied.length, 1);
  assert.equal(denied[0]!.toolName, "PluginManager");
  assert.match(String(denied[0]!.reason), /auto-review/u);
  assert.equal(denied[0]!.toolCallId, "call_1");

  inputs.length = 0;
  const byUser = await executorWith("build", { decision: "deny", reason: "Denied by the user" }, inputs).execute({
    id: "call_2",
    name: "PluginManager",
    input: { action: "install", plugin: "demo@local" },
  });
  assert.equal(byUser.success, false);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(inputs.filter((input) => input.hookEventName === "PermissionDenied").length, 0);
});

test("WorkspaceFolderAdded runs for a folder added after the task started, and only for that folder", async () => {
  const inputs: HookInput[] = [];
  const folders = { current: ["/work/a"] };
  const runner = createInMemoryHookRunner({});
  runner.register({ event: "WorkspaceFolderAdded", callback: (input) => void inputs.push(input) });
  const runtime = {
    hookRunner: runner,
    shuttingDown: false,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    config: { agentName: "main", workspaceIdentity: "local:/work" },
    sessionId: "ses_1",
    rootTraceContext: { traceId: "trace_1" },
    getMode: () => "build",
    executionPort: { resolveProjectFolders: async () => ({ folders: folders.current }) },
  };
  const watchers = new RuntimeHookWatchers(runtime as never);
  try {
    await watchers.sync();
    await new Promise((done) => setTimeout(done, 30));
    assert.equal(inputs.length, 0, "the folders the task started with are not announced");
    folders.current = ["/work/a", "/work/b"];
    await watchers.sync();
    await new Promise((done) => setTimeout(done, 30));
    assert.deepEqual(inputs.map((input) => (input as unknown as { folderPath: string }).folderPath), ["/work/b"]);
    await watchers.sync();
    await new Promise((done) => setTimeout(done, 30));
    assert.equal(inputs.length, 1, "a folder is announced once");
  } finally {
    watchers.stop();
  }
});
