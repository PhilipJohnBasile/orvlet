// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-serve-control-tools.row3301.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { McpBridgeTaskDetail } from "@orvlet/shared/mcp-bridge";
import { McpBridgeClientError } from "../src/mcp-serve/bridge-client.js";
import { createLocalEnvironmentBackend, isAllowedEnvironmentWriteCallerMode, type EnvironmentCallerMode } from "../src/mcp-serve/environment-tools.js";
import { createOrvletMcpServer, type McpBridgeCaller, type OrvletMcpServerDeps } from "../src/mcp-serve/server.js";

test("native writable mode aliases and restrictive modes agree with the live task projection", () => {
  for (const mode of ["edit", "autoEdit", "turbo", "ask", "yolo", "build"]) assert.ok(isAllowedEnvironmentWriteCallerMode(mode));
  for (const mode of ["plan", "read-only", "auto", "", "unknown"]) assert.ok(!isAllowedEnvironmentWriteCallerMode(mode));
});

class MemoryClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly notifications: JSONRPCMessage[] = [];
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const msg = this.buffer.readMessage();
        if (!msg) break;
        if ("method" in msg && !("id" in msg)) this.notifications.push(msg);
        this.onmessage?.(msg);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.output.end();
    this.onclose?.();
  }
}

function makeTask(taskId: string, status: McpBridgeTaskDetail["status"], extra: Partial<McpBridgeTaskDetail> = {}): McpBridgeTaskDetail {
  return {
    taskId,
    title: `Task ${taskId}`,
    status,
    canStop: status === "running",
    canReply: status !== "running",
    olderItemsOmitted: false,
    pending: status === "approval" ? { kind: "approval", title: "Allow Shell?" } : null,
    items: [{ kind: "assistant", id: 1, text: `Result for ${taskId}`, streaming: false, at: 1 }],
    ...extra,
  };
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((block) => block.text ?? "").join("\n");
}

async function openHarness(deps: OrvletMcpServerDeps) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const server = createOrvletMcpServer(deps);
  const serverTransport = new StdioServerTransport(
    toServer as unknown as NodeJS.ReadStream,
    fromServer as unknown as NodeJS.WriteStream,
  );
  await server.connect(serverTransport);
  const clientTransport = new MemoryClientTransport(fromServer, toServer);
  const client = new Client({ name: "Row3301 Control Client", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(clientTransport);
  return {
    client,
    transport: clientTransport,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test("tool descriptors carry accurate read-only vs destructive annotations and unlock in progressive tool_search", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "row3301-ctrl-meta-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, "environment-preferences.json");

  const bridge: McpBridgeCaller = (async (method) => {
    if (method === "capabilities") return { knowledgeSearch: false };
    throw new McpBridgeClientError("unavailable", "unused");
  }) as McpBridgeCaller;

  const full = await openHarness({
    bridge,
    version: "2026.11.24",
    environment: createLocalEnvironmentBackend({ version: "2026.11.24", env: { ORVLET_ENVIRONMENT_PREFERENCES_FILE: envFile } }),
  });
  t.after(() => full.close());

  const { tools } = await full.client.listTools();
  const bgWait = tools.find((tool) => tool.name === "background_wait");
  const envRead = tools.find((tool) => tool.name === "environment_read");
  const envUpdate = tools.find((tool) => tool.name === "environment_preferences_update");

  assert.ok(bgWait);
  assert.equal(bgWait.annotations?.readOnlyHint, true);
  assert.equal(bgWait.annotations?.destructiveHint, false);

  assert.ok(envRead);
  assert.equal(envRead.annotations?.readOnlyHint, true);
  assert.equal(envRead.annotations?.destructiveHint, false);

  assert.ok(envUpdate);
  assert.equal(envUpdate.annotations?.readOnlyHint, false);
  assert.equal(envUpdate.annotations?.destructiveHint, true);

  // Progressive discovery finds and unlocks all 3 tools under tasks / environment categories.
  const prog = await openHarness({
    bridge,
    version: "2026.11.24",
    progressive: true,
    environment: createLocalEnvironmentBackend({ version: "2026.11.24", env: { ORVLET_ENVIRONMENT_PREFERENCES_FILE: envFile } }),
  });
  t.after(() => prog.close());

  const foundEnv = await prog.client.callTool({
    name: "tool_search",
    arguments: { query: "environment preferences", category: "environment" },
  });
  const envNames = (foundEnv.structuredContent as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name);
  assert.ok(envNames.includes("environment_read"));
  assert.ok(envNames.includes("environment_preferences_update"));

  const foundBg = await prog.client.callTool({
    name: "tool_search",
    arguments: { query: "background_wait", category: "tasks" },
  });
  const bgNames = (foundBg.structuredContent as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name);
  assert.ok(bgNames.includes("background_wait"));
});

test("background_wait polls running tasks to settlement, reports unmatched & approval states, and honors timeout and waiting=false", async (t) => {
  let clock = 10_000;
  let pollsForT1 = 0;
  const bridge: McpBridgeCaller = (async (method, params) => {
    if (method === "capabilities") return { knowledgeSearch: false };
    if (method === "tasks.read") {
      const taskId = (params as { taskId: string }).taskId;
      if (taskId === "t-done-later") {
        pollsForT1 += 1;
        return { task: makeTask(taskId, pollsForT1 >= 2 ? "done" : "running") };
      }
      if (taskId === "t-needs-approval") {
        return { task: makeTask(taskId, "approval") };
      }
      if (taskId === "t-still-running") {
        return { task: makeTask(taskId, "running") };
      }
      throw new McpBridgeClientError("not_found", `Task ${taskId} was not found.`);
    }
    throw new McpBridgeClientError("invalid_request", `Unexpected method ${method}`);
  }) as McpBridgeCaller;

  const harness = await openHarness({
    bridge,
    version: "2026.11.24",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  t.after(() => harness.close());

  // Polls until t-done-later settles, immediately surfaces t-needs-approval (never auto-approving), and reports missing task as unmatched.
  const settled = await harness.client.callTool({
    name: "background_wait",
    arguments: { task_ids: ["t-done-later", "t-needs-approval", "t-missing"], timeout_seconds: 10 },
  });
  assert.equal(settled.isError, undefined, textOf(settled));
  const data = settled.structuredContent as {
    waiting: boolean;
    matched: string[];
    unmatched: string[];
    settled: Array<{ task_id: string; status: string }>;
    pending: unknown[];
    timed_out: boolean;
  };
  assert.equal(data.waiting, true);
  assert.deepEqual(data.matched, ["t-done-later", "t-needs-approval"]);
  assert.deepEqual(data.unmatched, ["t-missing"]);
  assert.equal(data.pending.length, 0);
  assert.equal(data.timed_out, false);
  assert.deepEqual(
    data.settled.map((entry) => [entry.task_id, entry.status]),
    [
      ["t-needs-approval", "approval"],
      ["t-done-later", "done"],
    ],
  );

  // Bounded timeout reports timed_out: true without hanging.
  const timedOut = await harness.client.callTool({
    name: "background_wait",
    arguments: { task_ids: ["t-still-running"], timeout_seconds: 4 },
  });
  assert.equal(timedOut.isError, undefined);
  assert.equal((timedOut.structuredContent as { timed_out: boolean }).timed_out, true);
  assert.equal((timedOut.structuredContent as { pending: unknown[] }).pending.length, 1);

  // waiting=false inspects once without polling or timing out.
  const noWait = await harness.client.callTool({
    name: "background_wait",
    arguments: { task_ids: ["t-still-running"], waiting: false, timeout_seconds: 30 },
  });
  assert.equal(noWait.isError, undefined);
  assert.equal((noWait.structuredContent as { waiting: boolean; timed_out: boolean }).waiting, false);
  assert.equal((noWait.structuredContent as { timed_out: boolean }).timed_out, false);

  // Duplicate task_ids rejected by strict schema validation.
  const duplicate = await harness.client
    .callTool({ name: "background_wait", arguments: { task_ids: ["t-1", "t-1"] } })
    .then((res) => res.isError === true, () => true);
  assert.equal(duplicate, true);
});

test("environment_read projects identity & preferences without leaking credentials and caps custom_instructions at 4000 chars", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "row3301-env-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, "environment-preferences.json");
  await writeFile(
    envFile,
    JSON.stringify({
      defaultThreadEnvMode: "worktree",
      apiKey: "sk-secret-do-not-leak",
      token: "tok-secret-do-not-leak",
      sourceControlWritingStyle: {
        mode: "custom",
        followChangeRequestTemplates: false,
        customInstructions: "Z".repeat(4_500),
      },
    }),
    { mode: 0o600 },
  );

  const bridge: McpBridgeCaller = (async (method) => {
    if (method === "capabilities") return { knowledgeSearch: false };
    throw new McpBridgeClientError("unavailable", "unused");
  }) as McpBridgeCaller;

  const harness = await openHarness({
    bridge,
    version: "2026.11.24",
    environment: createLocalEnvironmentBackend({
      version: "2026.11.24",
      environmentId: "local-dev",
      label: "Dev Workstation",
      platform: "linux",
      env: { ORVLET_ENVIRONMENT_PREFERENCES_FILE: envFile },
    }),
  });
  t.after(() => harness.close());

  const result = await harness.client.callTool({ name: "environment_read", arguments: {} });
  assert.equal(result.isError, undefined, textOf(result));
  const rawText = textOf(result);
  assert.ok(!rawText.includes("sk-secret-do-not-leak"));
  assert.ok(!rawText.includes("tok-secret-do-not-leak"));
  const structured = result.structuredContent as {
    environment_id: string;
    label: string;
    server_version: string;
    platform: string;
    preferences: {
      default_thread_env_mode: string;
      source_control_writing_style: { custom_instructions: string; truncated: boolean };
    };
  };
  assert.equal(structured.environment_id, "local-dev");
  assert.equal(structured.label, "Dev Workstation");
  assert.equal(structured.server_version, "2026.11.24");
  assert.equal(structured.platform, "linux");
  assert.equal(structured.preferences.default_thread_env_mode, "worktree");
  assert.equal(structured.preferences.source_control_writing_style.custom_instructions.length, 4_000);
  assert.equal(structured.preferences.source_control_writing_style.truncated, true);

  // Mismatched environment_id is refused.
  const mismatch = await harness.client.callTool({
    name: "environment_read",
    arguments: { environment_id: "foreign-host" },
  });
  assert.equal(mismatch.isError, true);
  assert.match(textOf(mismatch), /Unknown environment_id/u);
});

test("environment_preferences_update enforces live default/full-access caller, merges partial patches, and preserves permission modes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "row3301-env-write-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, "environment-preferences.json");
  const taskStatuses: Record<string, McpBridgeTaskDetail["status"]> = {
    "task-live": "running",
    "task-done": "done",
    "task-another": "running",
  };
  const bridgeCalls: string[] = [];

  const bridge: McpBridgeCaller = (async (method, params) => {
    bridgeCalls.push(method);
    if (method === "capabilities") return { knowledgeSearch: false };
    if (method === "tasks.read") {
      const taskId = (params as { taskId: string }).taskId;
      const status = taskStatuses[taskId];
      if (!status) throw new McpBridgeClientError("not_found", "not found");
      return { task: makeTask(taskId, status, { environmentCallerMode: "default" }) };
    }
    throw new McpBridgeClientError("invalid_request", `Unexpected ${method}`);
  }) as McpBridgeCaller;

  const makeBackend = () =>
    createLocalEnvironmentBackend({
      version: "2026.11.24",
      env: { ORVLET_ENVIRONMENT_PREFERENCES_FILE: envFile },
    });

  // 1. Live default caller updates preferences atomically with mode 0600, omitting untouched fields.
  const defaultCaller = await openHarness({
    bridge,
    version: "2026.11.24",
    defaultTaskId: "task-live",
    callerMode: "default",
    environment: makeBackend(),
  });
  t.after(() => defaultCaller.close());

  const updated = await defaultCaller.client.callTool({
    name: "environment_preferences_update",
    arguments: {
      default_thread_env_mode: "worktree",
      background_activity: { profile: "performance" },
      source_control_writing_style: { mode: "conventional_commits", custom_instructions: "Keep subjects <= 72 chars." },
    },
  });
  assert.equal(updated.isError, undefined, textOf(updated));
  assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  const disk = JSON.parse(await readFile(envFile, "utf8")) as Record<string, unknown>;
  assert.equal(disk.defaultThreadEnvMode, "worktree");
  assert.match(String(disk.backgroundActivityRequestId), /^[\da-f-]{36}$/u);
  assert.equal(JSON.stringify(updated).includes(String(disk.backgroundActivityRequestId)), false);
  assert.equal("permissionMode" in disk, false, "never writes or overrides task permission modes");

  // Clearing custom_instructions with "" works while preserving other writing-style fields.
  const cleared = await defaultCaller.client.callTool({
    name: "environment_preferences_update",
    arguments: {
      source_control_writing_style: { custom_instructions: "" },
    },
  });
  assert.equal(cleared.isError, undefined, textOf(cleared));
  const clearedData = cleared.structuredContent as {
    default_thread_env_mode: string;
    source_control_writing_style: { mode: string; custom_instructions: string };
  };
  assert.equal(clearedData.default_thread_env_mode, "worktree");
  assert.equal(clearedData.source_control_writing_style.mode, "conventional_commits");
  assert.equal(clearedData.source_control_writing_style.custom_instructions, "");
  const requestId = async () => JSON.parse(await readFile(envFile, "utf8")).backgroundActivityRequestId;
  assert.equal(await requestId(), disk.backgroundActivityRequestId);
  const repeated = await defaultCaller.client.callTool({
    name: "environment_preferences_update",
    arguments: { background_activity: { profile: "performance" } },
  });
  assert.equal(repeated.isError, undefined, textOf(repeated));
  assert.notEqual(await requestId(), disk.backgroundActivityRequestId);

  // A bound server cannot borrow a different task, even if it is running.
  const switched = await defaultCaller.client.callTool({
    name: "environment_preferences_update",
    arguments: { caller_task_id: "task-another", new_worktrees_start_from_origin: false },
  });
  assert.equal(switched.isError, true);
  assert.match(textOf(switched), /bound/u);

  // An unbound server (the desktop bridge) must check the live task on each write.
  let mode: McpBridgeTaskDetail["environmentCallerMode"];
  let returnedId = "task-live";
  const unbound = await openHarness({
    bridge: (async (method, params) => {
      if (method === "capabilities") return { knowledgeSearch: false };
      assert.equal(method, "tasks.read");
      const id = (params as { taskId: string }).taskId;
      return { task: makeTask(id === "task-live" ? returnedId : id, taskStatuses[id]!, { environmentCallerMode: mode }) };
    }) as McpBridgeCaller,
    version: "2026.11.24",
    environment: makeBackend(),
  });
  t.after(() => unbound.close());
  const attempt = () => unbound.client.callTool({
    name: "environment_preferences_update",
    arguments: { caller_task_id: "task-live", new_worktrees_start_from_origin: false },
  });
  const original = await readFile(envFile, "utf8");
  for (const restricted of ["plan", "read-only", undefined] as const) {
    mode = restricted;
    const result = await attempt();
    assert.equal(result.isError, true, String(restricted));
    assert.match(textOf(result), /default or full-access/u);
    assert.equal(await readFile(envFile, "utf8"), original);
  }
  mode = "full-access";
  returnedId = "task-another";
  assert.equal((await attempt()).isError, true);
  assert.equal(await readFile(envFile, "utf8"), original);
  returnedId = "task-live";
  assert.equal((await attempt()).isError, undefined);
  assert.equal(JSON.parse(await readFile(envFile, "utf8")).newWorktreesStartFromOrigin, false);
  mode = "plan";
  assert.equal((await attempt()).isError, true);

  // Settled (non-running) caller task is refused.
  const settledCaller = await unbound.client.callTool({
    name: "environment_preferences_update",
    arguments: { caller_task_id: "task-done", new_worktrees_start_from_origin: false },
  });
  assert.equal(settledCaller.isError, true);
  assert.match(textOf(settledCaller), /live running caller task/u);

  // Unknown fields (such as permission_mode or credentials) are rejected by strict Zod validation.
  const forbiddenField = await defaultCaller.client
    .callTool({
      name: "environment_preferences_update",
      arguments: { new_worktrees_start_from_origin: false, permission_mode: "yolo" },
    })
    .then((res) => res.isError === true, () => true);
  assert.equal(forbiddenField, true);

  // 2. Plan / read-only caller modes and subagents are refused without mutating preferences.
  for (const blockedMode of ["plan", "read-only"] as const satisfies readonly EnvironmentCallerMode[]) {
    const blocked = await openHarness({
      bridge,
      version: "2026.11.24",
      defaultTaskId: "task-live",
      callerMode: blockedMode,
      environment: makeBackend(),
    });
    const res = await blocked.client.callTool({
      name: "environment_preferences_update",
      arguments: { enable_provider_update_checks: false },
    });
    await blocked.close();
    assert.equal(res.isError, true);
    assert.match(textOf(res), /default or full-access/u);
  }

  const subagent = await openHarness({
    bridge,
    version: "2026.11.24",
    defaultTaskId: "task-live",
    isSubagent: true,
    callerMode: "full-access",
    environment: makeBackend(),
  });
  const subagentRes = await subagent.client.callTool({
    name: "environment_preferences_update",
    arguments: { enable_provider_update_checks: false },
  });
  await subagent.close();
  assert.equal(subagentRes.isError, true);
  assert.match(textOf(subagentRes), /Subagents cannot update/u);

  // Verify no blocked call mutated tasks.setConfig or changed enableProviderUpdateChecks.
  assert.equal(bridgeCalls.includes("tasks.setConfig"), false);
  const afterRead = await defaultCaller.client.callTool({ name: "environment_read", arguments: {} });
  assert.equal(
    (afterRead.structuredContent as { preferences: { enable_provider_update_checks: boolean } }).preferences
      .enable_provider_update_checks,
    true,
  );
});

test("environment preference updates leave unreadable records intact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-prefs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "prefs.json");
  const backend = createLocalEnvironmentBackend({ version: "1", env: { ORVLET_ENVIRONMENT_PREFERENCES_FILE: path } });
  for (const bad of ["{", '{"backgroundActivity":{"profile":"unknown"}}']) {
    await writeFile(path, bad);
    await assert.rejects(backend.updatePreferences({ backgroundActivity: { profile: "performance" } }), /Repair the local/u);
    assert.equal(await readFile(path, "utf8"), bad);
  }
});
