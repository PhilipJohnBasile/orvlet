// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-v135-server-bindings.row3455.test.ts
// Row 3455 (specs/acp.md, specs/external-agents.md): Real `orvlet acp` server & external-agent
// workspace-folder binding tests for ACP v1.35.0 contracts with a scripted loopback model.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  ACP_SCHEMA_VERSION_V135,
  acpPlanUpdateNotificationSchema,
  acpSubagentRecordSchema,
} from "@orvlet/shared/dec2026-acp-v135";
import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE, SessionEventType } from "@orvlet/contracts";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.js";
import {
  buildAcpV135SubagentRecordFromEvent,
  buildAcpV135SubagentRecordFromTask,
} from "../src/acp/v135.js";
import { resolveExternalAgentForApp } from "../src/app/external-agent-binding.js";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.js";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { options: Array<{ optionId: string; kind: string }> };
    const allow = params.options.find((option) => option.kind === "allow_once");
    return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
  };
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

test("initialize reports acpSchemaVersion 1.35.0 without fabricating auth or additionalDirectories capabilities", { timeout: 60_000 }, async () => {
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  const result = init.result as Record<string, any>;
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.authMethods, []);
  assert.equal(result._meta?.orvlet?.acpSchemaVersion, ACP_SCHEMA_VERSION_V135);
  assert.equal(result.agentCapabilities?._meta?.acpSchemaVersion, ACP_SCHEMA_VERSION_V135);
  assert.equal(result.agentCapabilities?.auth, undefined, "no fabricated auth/logout capability");
  assert.equal(result.agentCapabilities?.sessionCapabilities?.additionalDirectories, undefined, "additionalDirectories stays unadvertised");

  // Auth and unadvertised methods fail closed with -32601 unsupported_method.
  for (const [method, params] of [
    ["authenticate", { methodId: "cli" }],
    ["auth/logout", { methodId: "cli", revokeRemoteSession: true }],
    ["session/set_additional_directories", { sessionId: "s1", additionalDirectories: [{ path: "/tmp" }] }],
  ] as const) {
    const res = await client.call(method, params);
    const err = res.error as { code: number; data?: { reason?: string; method?: string } };
    assert.equal(err.code, -32601, `${method} must stay unsupported`);
    assert.equal(err.data?.reason, "unsupported_method");
    assert.equal(err.data?.method, method);
  }
});

test("session/new accepts empty additionalDirectories and rejects malformed or non-empty v1.35 descriptors with -32602", { timeout: 60_000 }, async () => {
  const empty = await client.call("session/new", { cwd: home.workspace, mcpServers: [], additionalDirectories: [] });
  assert.equal(empty.error, undefined, JSON.stringify(empty.error));
  await client.call("session/close", { sessionId: (empty.result as { sessionId: string }).sessionId });

  const nonEmpty = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    additionalDirectories: [{ path: home.home, readOnly: true }],
  });
  const nonEmptyErr = nonEmpty.error as { code: number; data?: { issues?: Array<{ message: string }> } };
  assert.equal(nonEmptyErr.code, -32602);
  assert.ok(nonEmptyErr.data?.issues?.some((issue) => /additional workspace roots are not supported/u.test(issue.message)));

  const malformed = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    additionalDirectories: [{ path: "relative/not-allowed", readOnly: true }],
  });
  assert.equal((malformed.error as { code: number }).code, -32602);
});

test("TodoWrite emits both legacy plan updates and monotonic ACP v1.35 session/plan_update notifications", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;

  model.script.push(
    {
      toolCall: {
        id: "call_plan_1",
        name: "TodoWrite",
        arguments: {
          todos: [
            { id: "step-1", content: "Audit ACP schema", status: "in_progress", priority: "high" },
            { id: "step-2", content: "Wire bindings", status: "pending", priority: "medium" },
          ],
        },
      },
    },
    {
      toolCall: {
        id: "call_plan_2",
        name: "TodoWrite",
        arguments: {
          todos: [
            { id: "step-1", content: "Audit ACP schema", status: "completed", priority: "high" },
            { id: "step-2", content: "Wire bindings", status: "in_progress", priority: "medium" },
          ],
        },
      },
    },
    { text: ["Plan updated."] },
  );

  const beforeNotifications = client.notifications.length;
  const response = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Plan the ACP v1.35 work" }],
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.deepEqual(response.result, { stopReason: "end_turn" });

  const turnNotifications = client.notifications.slice(beforeNotifications);
  const v135Plans = turnNotifications
    .filter((message) => message.method === "session/plan_update")
    .map((message) => acpPlanUpdateNotificationSchema.parse({ method: message.method, params: message.params }));
  assert.equal(v135Plans.length, 2, "two TodoWrite calls emit two validated session/plan_update notifications");
  assert.deepEqual(v135Plans.map((n) => n.params.revision), [0, 1], "revisions increase monotonically per session");
  assert.equal(v135Plans[0]?.params.sessionId, sessionId);
  assert.equal(v135Plans[0]?.params.entries[0]?.id, "step-1");
  assert.equal(v135Plans[0]?.params.entries[0]?.status, "in_progress");
  assert.equal(v135Plans[1]?.params.entries[0]?.status, "completed");

  const legacyPlans = client.updates(sessionId).filter((u) => u.sessionUpdate === "plan");
  assert.ok(legacyPlans.length >= 2, "legacy v1.23 plan updates remain intact");
  await client.call("session/close", { sessionId });
});

test("real subagent delegation emits validated ACP v1.35 session/subagent_update notifications and _orvlet/session/tasks subagents", { timeout: 120_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;

  model.script.push(
    {
      toolCall: {
        id: "call_sub_1",
        name: "Agent",
        arguments: {
          description: "Inspect files",
          prompt: "Check README briefly",
          subagent_type: "Explore",
        },
      },
    },
    { text: ["Subagent inspected files."] },
    { text: ["Parent complete."] },
  );

  const beforeNotifications = client.notifications.length;
  const prompt = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Delegate to Explore" }],
  });
  assert.equal(prompt.error, undefined, JSON.stringify(prompt.error));
  assert.deepEqual(prompt.result, { stopReason: "end_turn" });

  const subagentUpdates = client.notifications
    .slice(beforeNotifications)
    .filter((message) => message.method === "session/subagent_update")
    .map((message) => acpSubagentRecordSchema.parse(message.params));
  assert.ok(subagentUpdates.length >= 2, `expected running + completed subagent updates, got ${JSON.stringify(subagentUpdates)}`);
  assert.equal(subagentUpdates[0]?.parentSessionId, sessionId);
  assert.equal(subagentUpdates[0]?.role, "Explore");
  assert.equal(subagentUpdates[0]?.status, "running");
  assert.equal(subagentUpdates[0]?.workspacePath, home.workspace);
  assert.equal(subagentUpdates[0]?.workspaceIdentity, home.workspace);
  assert.equal(subagentUpdates.at(-1)?.status, "completed");

  const tasksRes = await client.call("_orvlet/session/tasks", { sessionId });
  assert.equal(tasksRes.error, undefined, JSON.stringify(tasksRes.error));
  const { subagents } = tasksRes.result as { tasks: unknown[]; subagents: unknown[] };
  assert.ok(Array.isArray(subagents) && subagents.length >= 1);
  const parsedTaskSubagent = acpSubagentRecordSchema.parse(subagents[0]);
  assert.equal(parsedTaskSubagent.parentSessionId, sessionId);
  assert.equal(parsedTaskSubagent.role, "Explore");
  assert.equal(parsedTaskSubagent.status, "completed");
  await client.call("session/close", { sessionId });
});

test("session workspaceIdentity propagates into session/subagent_update and _orvlet/session/tasks; stopped/killed map to cancelled", { timeout: 120_000 }, async () => {
  // Pure mapping check for stopped/killed background subagent statuses.
  for (const status of ["stopped", "killed", "cancelled", "canceled"] as const) {
    const fromEvent = buildAcpV135SubagentRecordFromEvent(
      {
        id: "evt_1" as never,
        sessionId: "sess_parent" as never,
        sequenceNumber: 1,
        timestamp: new Date(),
        type: SessionEventType.SubagentStopped,
        payload: { childSessionId: "child_1", agentType: "Explore", status },
      } as never,
      { parentSessionId: "sess_parent", workingDirectory: "/workspace/app", workspaceIdentity: "remote:ssh:box:/workspace/app" },
    );
    assert.equal(fromEvent?.status, "cancelled", `SubagentStopped status=${status} maps to cancelled`);
    assert.equal(fromEvent?.workspaceIdentity, "remote:ssh:box:/workspace/app");

    const fromTask = buildAcpV135SubagentRecordFromTask(
      { kind: "subagent", taskId: "t_1", childSessionId: "child_1", subagentType: "Explore", status },
      { parentSessionId: "sess_parent", workingDirectory: "/workspace/app", workspaceIdentity: "remote:ssh:box:/workspace/app" },
    );
    assert.equal(fromTask?.status, "cancelled", `Task status=${status} maps to cancelled`);
    assert.equal(fromTask?.workspaceIdentity, "remote:ssh:box:/workspace/app");
  }

  // Malformed workspaceIdentity on session/new fails validation with -32602.
  const badMeta = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { workspaceIdentity: "bad\u0007identity" } },
  });
  assert.equal((badMeta.error as { code: number }).code, -32602);

  // Explicit workspaceIdentity on session/new propagates to live subagent notifications and task tree.
  const customIdentity = "remote:ssh:devbox:/workspace/custom";
  const created = await client.call("session/new", {
    cwd: home.workspace,
    mcpServers: [],
    _meta: { orvlet: { workspaceIdentity: customIdentity } },
  });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;

  model.script.push(
    {
      toolCall: {
        id: "call_sub_ws",
        name: "Agent",
        arguments: { description: "Check ws", prompt: "Check README briefly", subagent_type: "Explore" },
      },
    },
    { text: ["Done checking."] },
    { text: ["Parent finished."] },
  );

  const beforeNotifications = client.notifications.length;
  const prompt = await client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Run Explore with workspaceIdentity" }],
  });
  assert.equal(prompt.error, undefined, JSON.stringify(prompt.error));

  const subagentUpdates = client.notifications
    .slice(beforeNotifications)
    .filter((message) => message.method === "session/subagent_update")
    .map((message) => acpSubagentRecordSchema.parse(message.params));
  assert.ok(subagentUpdates.length >= 2);
  for (const update of subagentUpdates) {
    assert.equal(update.workspacePath, home.workspace);
    assert.equal(update.workspaceIdentity, customIdentity);
  }

  const tasksRes = await client.call("_orvlet/session/tasks", { sessionId });
  assert.equal(tasksRes.error, undefined, JSON.stringify(tasksRes.error));
  const { subagents } = tasksRes.result as { subagents: unknown[] };
  assert.ok(subagents.length >= 1);
  const parsedTask = acpSubagentRecordSchema.parse(subagents[0]);
  assert.equal(parsedTask.workspacePath, home.workspace);
  assert.equal(parsedTask.workspaceIdentity, customIdentity);
  await client.call("session/close", { sessionId });
});

test("resolveExternalAgentForApp forwards user-configured project folders read-only for non-worktree tasks and omits them for worktrees", { timeout: 60_000 }, async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "orvlet-v135-binding-"));
  const fakeHome = join(scratchRoot, "home");
  const primaryDir = join(scratchRoot, "primary");
  const extraDir = join(scratchRoot, "shared-lib");
  const agentScript = join(scratchRoot, "agent.mjs");
  const wireLog = join(scratchRoot, "wire.jsonl");
  try {
    await mkdir(join(fakeHome, ".orvlet", "cli"), { recursive: true });
    await mkdir(primaryDir, { recursive: true });
    await mkdir(extraDir, { recursive: true });
    const realExtraDir = await realpath(extraDir);
    const workspaceIdentity = "remote:ssh:devbox:/workspace/primary";
    await writeFile(
      join(fakeHome, ".orvlet", "cli", "project-folders.json"),
      JSON.stringify({ version: 1, projects: { [workspaceIdentity]: { folders: [extraDir] } } }),
      "utf8",
    );
    await writeFile(
      agentScript,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.env.WIRE_LOG;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (log) appendFileSync(log, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } } } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s-bound" } });
  else if (msg.method === "session/prompt") send({ id: msg.id, result: { stopReason: "end_turn" } });
});
`,
      "utf8",
    );
    await writeFile(
      join(fakeHome, ".orvlet", "cli", "external-agents.json"),
      JSON.stringify({
        version: 1,
        agents: [{ id: "v135-dir-peer", title: "V135 Dir Peer", command: process.execPath, args: [agentScript], env: ["WIRE_LOG"] }],
      }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      WIRE_LOG: wireLog,
    };
    const emptyStore = { sessionEntries: async () => [] } as never;

    const port = await resolveExternalAgentForApp({
      request: { agentId: "v135-dir-peer", useWorktree: false },
      resume: false,
      sessionId: "sess_dir_1" as never,
      sessionStore: emptyStore,
      workspacePath: primaryDir,
      workspaceIdentity,
      env,
      clientVersion: "test",
    });
    assert.ok(port);
    try {
      await port.runTurn({
        cwd: primaryDir,
        prompt: [{ type: "text", text: "hi" }],
        signal: new AbortController().signal,
        handlers: { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject" },
      });
    } finally {
      await port.close();
    }

    const wire1 = (await readFile(wireLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    assert.deepEqual(wire1.find((m) => m.method === "session/new")?.params?.additionalDirectories, [
      { path: realExtraDir, readOnly: true, workspaceIdentity },
    ]);

    // Single-checkout worktree task must NOT receive unrequested additional directories.
    const wireLog2 = join(scratchRoot, "wire-worktree.jsonl");
    const worktreePort = await resolveExternalAgentForApp({
      request: { agentId: "v135-dir-peer", useWorktree: true },
      resume: false,
      sessionId: "sess_dir_2" as never,
      sessionStore: emptyStore,
      workspacePath: primaryDir,
      workspaceIdentity,
      env: { ...env, WIRE_LOG: wireLog2 },
      worktreePort: { createWorktree: async () => ({ worktreePath: primaryDir, branch: "orvlet/wt", baseCommit: "abc" }) } as never,
      clientVersion: "test",
    });
    assert.ok(worktreePort);
    try {
      await worktreePort.runTurn({
        cwd: primaryDir,
        prompt: [{ type: "text", text: "hi" }],
        signal: new AbortController().signal,
        handlers: { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject" },
      });
    } finally {
      await worktreePort.close();
    }
    const wire2 = (await readFile(wireLog2, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    assert.equal(wire2.find((m) => m.method === "session/new")?.params?.additionalDirectories, undefined);

    // Resumed task with binding.worktree populated (even when useWorktree is false) must omit additionalDirectories.
    const wireLog3 = join(scratchRoot, "wire-resumed-worktree.jsonl");
    const resumedStore = {
      sessionEntries: async ({ type }: { type: string }) =>
        type === EXTERNAL_AGENT_SESSION_ENTRY_TYPE
          ? [
              {
                time: { updated: 100 },
                data: {
                  version: 1,
                  agentId: "v135-dir-peer",
                  title: "V135 Dir Peer",
                  useWorktree: false,
                  worktree: { path: primaryDir, branch: "orvlet/resumed", baseCommit: "def" },
                },
              },
            ]
          : [],
    } as never;
    const resumedWorktreePort = await resolveExternalAgentForApp({
      resume: true,
      sessionId: "sess_dir_3" as never,
      sessionStore: resumedStore,
      workspacePath: primaryDir,
      workspaceIdentity,
      env: { ...env, WIRE_LOG: wireLog3 },
      clientVersion: "test",
    });
    assert.ok(resumedWorktreePort);
    try {
      await resumedWorktreePort.runTurn({
        cwd: primaryDir,
        prompt: [{ type: "text", text: "hi" }],
        signal: new AbortController().signal,
        handlers: { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject" },
      });
    } finally {
      await resumedWorktreePort.close();
    }
    const wire3 = (await readFile(wireLog3, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    assert.equal(wire3.find((m) => m.method === "session/new")?.params?.additionalDirectories, undefined);

    // Falls back to USERPROFILE when HOME is unset in env.
    const wireLog4 = join(scratchRoot, "wire-userprofile.jsonl");
    const fakeBin = join(scratchRoot, "bin");
    await mkdir(fakeBin, { recursive: true });
    const fakeGoose = join(fakeBin, "goose");
    await writeFile(
      fakeGoose,
      `#!/bin/sh\nexport WIRE_LOG=${JSON.stringify(wireLog4)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(agentScript)} "$@"\n`,
      "utf8",
    );
    await chmod(fakeGoose, 0o755);
    const userProfileEnv: NodeJS.ProcessEnv = {
      PATH: fakeBin,
      USERPROFILE: fakeHome,
    };
    const userProfilePort = await resolveExternalAgentForApp({
      request: { agentId: "goose", useWorktree: false },
      resume: false,
      sessionId: "sess_dir_4" as never,
      sessionStore: emptyStore,
      workspacePath: primaryDir,
      workspaceIdentity,
      env: userProfileEnv,
      clientVersion: "test",
    });
    assert.ok(userProfilePort);
    try {
      await userProfilePort.runTurn({
        cwd: primaryDir,
        prompt: [{ type: "text", text: "hi" }],
        signal: new AbortController().signal,
        handlers: { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject" },
      });
    } finally {
      await userProfilePort.close();
    }
    const wire4 = (await readFile(wireLog4, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
    assert.deepEqual(wire4.find((m) => m.method === "session/new")?.params?.additionalDirectories, [
      { path: realExtraDir, readOnly: true, workspaceIdentity },
    ]);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});
