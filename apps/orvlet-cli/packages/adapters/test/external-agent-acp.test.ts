// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-*.test.ts
// A fake ACP agent over real stdio (specs/external-agents.md, "Verification").
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  ExternalAgentBindingData,
  ExternalAgentPermissionAnswer,
  ExternalAgentPermissionRequest,
  ExternalAgentSessionNotice,
  ExternalAgentTurnHandlers,
  ExternalAgentUpdate,
} from "@orvlet/contracts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.ts";
import type { ExternalAgentApprovalPolicy } from "../src/external-agent/approval-policy.ts";
import { listAgentSessions } from "../src/external-agent/acp-session-ops.ts";
import { openAgentSignIn } from "../src/external-agent/acp-sign-in-session.ts";
import { ExternalAgentError } from "../src/external-agent/errors.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-external-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...extra };
}

function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function recorder(answer: ExternalAgentPermissionAnswer = "allow_once") {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  const agentNotices: ExternalAgentSessionNotice[] = [];
  const permissions: ExternalAgentPermissionRequest[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (update) => updates.push(update),
    onNotice: (message) => notices.push(message),
    onAgentNotice: (notice) => agentNotices.push(notice),
    requestPermission: async (request) => {
      permissions.push(request);
      return answer;
    },
  };
  return { updates, notices, agentNotices, permissions, handlers };
}

async function start(
  t: test.TestContext,
  env: Record<string, string> = {},
  overrides: { command?: string; initializeTimeoutMs?: number; cancelGraceMs?: number } = {},
) {
  const dir = await tempDir(t);
  const log = join(dir, "agent.log");
  const connection = await AcpAgentConnection.start({
    agentId: "fake",
    title: "Fake Agent",
    command: overrides.command ?? process.execPath,
    args: overrides.command ? [] : [FAKE_AGENT],
    cwd: dir,
    env: baseEnv({ FAKE_ACP_LOG: log, ...env }),
    installHint: "Install the fake agent.",
    clientVersion: "test",
    ...(overrides.initializeTimeoutMs ? { initializeTimeoutMs: overrides.initializeTimeoutMs } : {}),
    ...(overrides.cancelGraceMs ? { cancelGraceMs: overrides.cancelGraceMs } : {}),
  });
  t.after(() => connection.close());
  const received = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number } });
  return { connection, dir, received };
}

test("initialize advertises no fs or terminal capability and streams a turn in order", async (t) => {
  const { connection, dir, received } = await start(t);
  assert.equal(connection.capabilities.loadSession, true);
  const sessionId = await connection.newSession(dir);
  const run = recorder();
  const result = await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "hello" }],
    handlers: run.handlers,
    signal: new AbortController().signal,
  });
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 });
  assert.deepEqual(
    run.updates.map((update) => update.type),
    ["reasoning", "reasoning", "plan", "tool_call", "tool_call", "tool_call", "tool_call", "text", "text", "usage"],
  );
  const tools = run.updates.filter((update) => update.type === "tool_call");
  const written = tools[2];
  assert.equal(written?.type === "tool_call" && written.toolCall.status, "completed");
  assert.deepEqual(written?.type === "tool_call" && written.toolCall.content, [
    { type: "diff", path: "/tmp/hello.txt", oldText: null, newText: "hello\n" },
  ]);
  const messages = await received();
  const initialize = messages.find((message) => message.method === "initialize");
  assert.deepEqual(initialize?.params?.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  });
  const created = messages.find((message) => message.method === "session/new");
  assert.deepEqual(created?.params, { cwd: dir, mcpServers: [] });
  assert.equal(messages.some((message) => message.method === "authenticate"), false, "never authenticates");
});

test("permission: allow once selects the allow_once option, deny selects reject_once", async (t) => {
  const { connection, dir } = await start(t);
  const sessionId = await connection.newSession(dir);
  const allow = recorder("allow_once");
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "permission" }], handlers: allow.handlers, signal: new AbortController().signal });
  assert.equal(allow.permissions.length, 1);
  assert.equal(allow.permissions[0]?.hasAllowOnce, true);
  assert.equal(allow.permissions[0]?.toolCall.title, "Edit notes.txt", "the request carries the announced tool call");
  assert.ok(allow.updates.some((update) => update.type === "text" && update.text === "verdict yes-once"));

  const deny = recorder("reject");
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "permission" }], handlers: deny.handlers, signal: new AbortController().signal });
  assert.ok(deny.updates.some((update) => update.type === "text" && update.text === "verdict no"));
  const failed = deny.updates.filter((update) => update.type === "tool_call").at(-1);
  assert.equal(failed?.type === "tool_call" && failed.toolCall.status, "failed");
});

test("agent requests other than request_permission are refused with method not found", async (t) => {
  const { connection, dir } = await start(t);
  const sessionId = await connection.newSession(dir);
  const run = recorder();
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "fs" }], handlers: run.handlers, signal: new AbortController().signal });
  assert.ok(run.updates.some((update) => update.type === "text" && update.text === "fs error -32601"));
});

test("cancel sends session/cancel, answers pending prompts and ends as cancelled", async (t) => {
  const { connection, dir, received } = await start(t);
  const sessionId = await connection.newSession(dir);
  const controller = new AbortController();
  const run = recorder();
  const turn = connection.prompt({ sessionId, prompt: [{ type: "text", text: "hang" }], handlers: run.handlers, signal: controller.signal });
  await waitUntil(() => run.updates.length > 0);
  controller.abort();
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  const messages = await received();
  assert.ok(messages.some((message) => message.method === "session/cancel" && message.params?.sessionId === sessionId));
  assert.equal(connection.isAlive, true, "an agent that honours cancel keeps running");
});

test("an agent that ignores cancel is stopped after the grace period", async (t) => {
  const { connection, dir } = await start(t, { FAKE_ACP_IGNORE_CANCEL: "1" }, { cancelGraceMs: 300 });
  const sessionId = await connection.newSession(dir);
  const controller = new AbortController();
  const run = recorder();
  const pid = connection.pid;
  const turn = connection.prompt({ sessionId, prompt: [{ type: "text", text: "hang" }], handlers: run.handlers, signal: controller.signal });
  await waitUntil(() => run.updates.length > 0);
  controller.abort();
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  await waitUntil(() => !isRunning(pid));
  assert.equal(connection.isAlive, false);
});

test("a crash fails the turn with the exit code and the end of stderr", async (t) => {
  const { connection, dir } = await start(t);
  const sessionId = await connection.newSession(dir);
  const run = recorder();
  await assert.rejects(
    connection.prompt({ sessionId, prompt: [{ type: "text", text: "crash" }], handlers: run.handlers, signal: new AbortController().signal }),
    (error: unknown) =>
      error instanceof ExternalAgentError &&
      error.code === "crashed" &&
      /Fake Agent stopped unexpectedly \(exit code 3\)/u.test(error.message) &&
      /something broke/u.test(error.message),
  );
  assert.equal(connection.isAlive, false);
});

test("a missing command reports not installed with the install hint", async (t) => {
  await assert.rejects(
    start(t, {}, { command: "/nonexistent/orvlet-fake-agent" }),
    (error: unknown) =>
      error instanceof ExternalAgentError &&
      error.code === "not_installed" &&
      error.message === "Fake Agent is not installed on this computer. Install the fake agent.",
  );
});

test("an authentication error asks the user to sign in with the agent's own tool", async (t) => {
  const { connection, dir } = await start(t, { FAKE_ACP_AUTH: "1" });
  await assert.rejects(connection.newSession(dir), (error: unknown) =>
    error instanceof ExternalAgentError && error.code === "auth_required" && /Orvlet does not sign in/u.test(error.message),
  );
});

test("another protocol version and a silent program are clear errors", async (t) => {
  await assert.rejects(start(t, { FAKE_ACP_VERSION: "3" }), (error: unknown) =>
    error instanceof ExternalAgentError && /speaks ACP version 3; Orvlet supports versions 1 and 2/u.test(error.message),
  );
  await assert.rejects(start(t, { FAKE_ACP_SILENT: "1" }, { initializeTimeoutMs: 400 }), (error: unknown) =>
    error instanceof ExternalAgentError && error.code === "timeout" && /may not support the Agent Client Protocol/u.test(error.message),
  );
});

function agent(
  t: test.TestContext,
  dir: string,
  binding: Partial<ExternalAgentBindingData>,
  env: Record<string, string> = {},
  extra: { createWorktree?: () => Promise<{ path: string; branch: string; baseCommit: string }> } = {},
) {
  const port = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false, ...binding },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: baseEnv({ FAKE_ACP_LOG: join(dir, "agent.log"), ...env }),
      installHint: "Install the fake agent.",
    }),
    directoryExists: async (path) => path === dir,
    clientVersion: "test",
    ...(extra.createWorktree ? { createWorktree: extra.createWorktree } : {}),
  });
  t.after(() => port.close());
  return port;
}

test("a resumed task loads its ACP session and ignores the replayed history", async (t) => {
  const dir = await tempDir(t);
  const port = agent(t, dir, { acpSessionId: "stored-session" });
  const run = recorder();
  const result = await port.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(run.updates.some((update) => update.type === "text" && update.text === "old answer"), false);
  assert.deepEqual(run.notices, []);
  assert.equal(port.binding().acpSessionId, "stored-session");
});

test("an agent without session/load starts a new session and says so", async (t) => {
  const dir = await tempDir(t);
  const port = agent(t, dir, { acpSessionId: "stored-session" }, { FAKE_ACP_NO_LOAD: "1" });
  const run = recorder();
  await port.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.equal(run.notices.length, 1);
  assert.match(run.notices[0]!, /could not resume its previous session/u);
  assert.equal(port.binding().acpSessionId, "fake-session-1");
});

test("working directory: worktree from the Host, recorded worktree reused, removed worktree refused", async (t) => {
  const dir = await tempDir(t);
  const inFolder = agent(t, dir, { useWorktree: false });
  assert.deepEqual(await inFolder.prepareWorkingDirectory(new AbortController().signal), { cwd: dir, createdWorktree: false });

  const withWorktree = agent(t, dir, { useWorktree: true }, {}, {
    createWorktree: async () => ({ path: dir, branch: "orvlet/fake-agent-task", baseCommit: "abc" }),
  });
  const first = await withWorktree.prepareWorkingDirectory(new AbortController().signal);
  assert.equal(first.createdWorktree, true);
  assert.equal(withWorktree.binding().worktree?.branch, "orvlet/fake-agent-task");
  const second = await withWorktree.prepareWorkingDirectory(new AbortController().signal);
  assert.equal(second.createdWorktree, false);

  const removed = agent(t, dir, { useWorktree: true, worktree: { path: "/gone", branch: "b", baseCommit: "c" } });
  await assert.rejects(removed.prepareWorkingDirectory(new AbortController().signal), /The worktree \/gone was removed\./u);

  const noHost = agent(t, dir, { useWorktree: true });
  await assert.rejects(noHost.prepareWorkingDirectory(new AbortController().signal), /Use a separate worktree/u);
});

test("closing the task ends the agent process", async (t) => {
  const dir = await tempDir(t);
  const port = agent(t, dir, {});
  const run = recorder();
  const log = join(dir, "agent.log");
  await port.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  const messages = (await readFile(log, "utf8")).trim().split("\n");
  assert.ok(messages.length > 0);
  // The pid is not exposed by the port; count processes running the fixture instead.
  const { execFileSync } = await import("node:child_process");
  const running = () =>
    execFileSync("ps", ["-axo", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter((line) => line.includes(FAKE_AGENT) && line.includes(process.execPath)).length;
  assert.ok(running() >= 1);
  await port.close();
  await waitUntil(() => running() === 0, 10_000);
});

test("an agent that exits before answering initialize fails the turn without an uncaught error", async (t) => {
  const dir = await tempDir(t);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));
  const port = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: ["-e", "process.stderr.write('config missing\\n'); process.exit(1)"],
      env: baseEnv(),
      installHint: "Install the fake agent.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => port.close());
  const run = recorder();
  await assert.rejects(
    port.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers }),
    (error: unknown) =>
      error instanceof ExternalAgentError && /exit code 1/u.test(error.message) && /config missing/u.test(error.message),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(uncaught, []);
});

test("Stop while the agent is still initializing ends the turn at once and stops the agent", async (t) => {
  const dir = await tempDir(t);
  const marker = `--orvlet-stop-during-start=${process.pid}-${Date.now()}`;
  const port = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_AGENT, marker],
      env: baseEnv({ FAKE_ACP_SILENT: "1" }),
      installHint: "Install the fake agent.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
    initializeTimeoutMs: 30_000,
  });
  t.after(() => port.close());
  const { execFileSync } = await import("node:child_process");
  const running = () =>
    execFileSync("ps", ["-axo", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter((line) => line.includes(marker) && !line.includes("ps -axo")).length;
  const controller = new AbortController();
  const turn = port.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: controller.signal, handlers: recorder().handlers });
  await waitUntil(() => running() > 0);
  const stoppedAt = Date.now();
  controller.abort();
  assert.deepEqual(await turn, { stopReason: "cancelled" });
  assert.ok(Date.now() - stoppedAt < 2_000, `the turn ended ${Date.now() - stoppedAt} ms after Stop`);
  await waitUntil(() => running() === 0, 5_000);
});

test("session notices from the agent are surfaced beside its content", async (t) => {
  const { connection, dir } = await start(t);
  const sessionId = await connection.newSession(dir);
  const run = recorder();
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "notice please" }], handlers: run.handlers, signal: new AbortController().signal });
  assert.deepEqual(run.agentNotices, [
    { level: "info", text: "Session title: Renamed by the agent" },
    { level: "warning", text: "The agent reached 80% of its context." },
    { level: "info", text: "Agent mode: plan" },
    { level: "error", text: "The agent could not read a file." },
  ]);
  assert.deepEqual(run.updates, [{ type: "text", text: "noticed" }]);
});

test("context compaction is requested over the live session and refused gracefully when unsupported", async (t) => {
  const make = async (env: Record<string, string> = {}) => {
    const dir = await tempDir(t);
    const port = new AcpExternalAgent({
      binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
      workspacePath: dir,
      resolveLaunch: async () => ({
        command: process.execPath,
        args: [FAKE_AGENT],
        env: baseEnv(env),
        installHint: "Install the fake agent.",
      }),
      directoryExists: async () => true,
      clientVersion: "test",
    });
    t.after(() => port.close());
    return { dir, port };
  };

  const supported = await make();
  assert.equal((await supported.port.compactContext()).supported, false, "an agent that is not running is not asked");
  await supported.port.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: supported.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const compacted = await supported.port.compactContext();
  assert.equal(compacted.supported, true);
  assert.match(compacted.message, /compacted its context: Earlier turns were summarized\./u);

  const unsupported = await make({ FAKE_ACP_NO_COMPACT: "1" });
  await unsupported.port.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: unsupported.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const refused = await unsupported.port.compactContext();
  assert.equal(refused.supported, false);
  assert.match(refused.message, /does not support context compaction over ACP/u);
});

// ---- Session options, models and commands (rows 3095, 3096) ----

test("options: config options, models and modes are listed, changed, announced live and restored on resume", async (t) => {
  const dir = await tempDir(t);
  const log = join(dir, "agent.log");
  const make = (acpSessionId?: string, selectedOptions?: Record<string, string>) =>
    new AcpExternalAgent({
      binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false, ...(acpSessionId ? { acpSessionId } : {}), ...(selectedOptions ? { selectedOptions } : {}) },
      workspacePath: dir,
      resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv({ FAKE_ACP_LOG: log, FAKE_ACP_OPTIONS: "1" }), installHint: "x" }),
      directoryExists: async () => true,
      clientVersion: "test",
    });
  const agent = make();
  t.after(() => agent.close());
  assert.equal(agent.sessionOptions?.(), undefined, "no options before the session is open");
  const live: string[] = [];
  agent.subscribeSessionOptions?.((snapshot) => live.push(snapshot.options.map((o) => `${o.id}=${o.currentValue}`).join(",")));
  const run = recorder();
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  const first = agent.sessionOptions!()!;
  assert.deepEqual(first.options.map((o) => [o.id, o.category, o.currentValue]), [["model", "model", "smart"], ["effort", "thought_level", "high"]]);
  assert.deepEqual(first.commands.map((c) => c.name), ["review", "$deploy"]);
  assert.equal(first.commands[1]?.inputHint, "environment");

  // The user's choice reaches the agent; the agent's own follow-on change updates the menu live.
  const changed = await agent.setSessionOption!("model", "fast");
  assert.equal(changed.options.find((o) => o.id === "model")?.currentValue, "fast");
  await waitUntil(() => live.some((entry) => entry.includes("effort=low")));
  assert.equal(agent.sessionOptions!()!.options.find((o) => o.id === "effort")?.currentValue, "low");
  assert.deepEqual(agent.binding().selectedOptions, { model: "fast" });
  await assert.rejects(agent.setSessionOption!("model", "unknown-value"), /does not offer the value/u);
  await assert.rejects(agent.setSessionOption!("nope", "x"), /offers no option named nope/u);

  // A new connection restores the choice with session/new (the fake keeps no sessions across processes).
  const resumed = make(undefined, agent.binding().selectedOptions);
  t.after(() => resumed.close());
  await resumed.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const countSets = async () =>
    (await readFile(log, "utf8")).trim().split("\n").filter((l) => (JSON.parse(l) as { method?: string }).method === "session/set_config_option").length;
  let sets = await countSets();
  for (let i = 0; i < 100 && sets < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    sets = await countSets();
  }
  assert.ok(sets >= 2, "the stored model choice is sent again");
});

test("commands: setup announcements are buffered until session/new returns its session id", async (t) => {
  const dir = await tempDir(t);
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: baseEnv({ FAKE_ACP_SETUP_COMMANDS: "1" }),
      installHint: "x",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  const snapshots: string[][] = [];
  agent.subscribeSessionOptions((view) => snapshots.push(view.commands.map((command) => command.name)));
  await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  assert.deepEqual(
    agent.sessionOptions()?.commands.map((command) => [command.name, command.inputHint]),
    [["setup", "target"], ["$setup-skill", undefined]],
  );
  assert.ok(snapshots.some((names) => names.includes("setup")), "the returned session's setup list is applied");
  assert.ok(
    snapshots.every((names) => !names.some((name) => name.startsWith("foreign"))),
    "notifications for another session are rejected, before and after the result",
  );
});

test("commands: session/load applies only its own setup snapshot and ignores replay", async (t) => {
  const dir = await tempDir(t);
  const agent = new AcpExternalAgent({
    binding: {
      version: 1,
      agentId: "fake",
      title: "Fake Agent",
      useWorktree: false,
      acpSessionId: "stored-session",
    },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: baseEnv({ FAKE_ACP_LOAD_COMMANDS: "1" }),
      installHint: "x",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  const snapshots: string[][] = [];
  agent.subscribeSessionOptions((view) => snapshots.push(view.commands.map((command) => command.name)));
  await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  assert.deepEqual(agent.sessionOptions()?.commands.map((command) => command.name), [
    "$loaded",
    "loaded",
  ]);
  assert.ok(snapshots.every((names) => !names.includes("foreign")));
  assert.ok(snapshots.every((names) => !names.includes("foreign-late")));
});

test("commands: a later live announcement replaces the list and a foreign session is ignored", async (t) => {
  const dir = await tempDir(t);
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv(), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  const snapshots: string[][] = [];
  agent.subscribeSessionOptions((view) => snapshots.push(view.commands.map((command) => command.name)));
  const signal = new AbortController().signal;
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal, handlers: recorder().handlers });
  await agent.runTurn({ prompt: [{ type: "text", text: "commands-live" }], cwd: dir, signal, handlers: recorder().handlers });
  assert.deepEqual(agent.sessionOptions()?.commands.map((command) => command.name), [
    "live",
    "$live-skill",
  ]);
  assert.ok(snapshots.some((names) => names.includes("live")));
  assert.ok(snapshots.every((names) => !names.some((name) => name.startsWith("foreign"))));
});

test("options: the legacy models and modes lists use set_model and set_mode", async (t) => {
  const dir = await tempDir(t);
  const log = join(dir, "agent.log");
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv({ FAKE_ACP_LOG: log, FAKE_ACP_OPTIONS: "1", FAKE_ACP_LEGACY: "1" }), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const options = agent.sessionOptions!()!.options;
  assert.deepEqual(options.map((o) => o.id), ["model", "mode"]);
  assert.equal(options[0]?.allowCustom, true, "a custom model id is accepted");
  await agent.setSessionOption!("model", "my-custom-model");
  await agent.setSessionOption!("mode", "plan");
  const sent = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
  assert.equal(sent.find((m) => m.method === "session/set_model")?.params?.modelId, "my-custom-model");
  assert.equal(sent.find((m) => m.method === "session/set_mode")?.params?.modeId, "plan");
});

test("options: an agent that reports none behaves exactly as before", async (t) => {
  const dir = await tempDir(t);
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv(), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  assert.deepEqual(agent.sessionOptions!()!.options, []);
});

test("a sign-in message from the agent is reported as needing sign-in, whatever its error code", async () => {
  const { translateAgentError } = await import("../src/external-agent/acp-connection-errors.ts");
  const { JsonRpcResponseError } = await import("../src/external-agent/json-rpc-peer.ts");
  const error = await translateAgentError({
    error: new JsonRpcResponseError(-32600, "fx needs access to Vercel AI Gateway. Run fx login to sign in, fx setup to use an API key."),
    method: "initialize",
    title: "fx",
    installHint: "",
    process: { exit: undefined, waitForExit: async () => ({ code: 0, signal: null }) } as never,
    closed: false,
  });
  assert.equal(error.code, "auth_required");
  assert.match(error.message, /Orvlet does not sign in for other agents/u);
});

// ---- ACP v2 preview negotiation with v1 fallback (row 3094) ----

test("initialize offers the newest version; a v1 agent and a v2 agent both work and share the mapping", async (t) => {
  const v1 = await start(t, {});
  assert.equal(v1.connection.capabilities.protocolVersion, 1);
  const initialize = (await v1.received()).find((m) => m.method === "initialize");
  assert.equal(initialize?.params?.protocolVersion, 2, "Orvlet offers the newest version it implements");
  const v1Run = recorder();
  await v1.connection.prompt({ sessionId: await v1.connection.newSession(v1.dir), prompt: [{ type: "text", text: "hello" }], handlers: v1Run.handlers, signal: new AbortController().signal });

  const v2 = await start(t, { FAKE_ACP_PROTOCOL: "2", FAKE_ACP_OPTIONS: "1" });
  assert.equal(v2.connection.capabilities.protocolVersion, 2);
  const sessionId = await v2.connection.newSession(v2.dir);
  const v2Run = recorder();
  await v2.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }], handlers: v2Run.handlers, signal: new AbortController().signal });
  assert.deepEqual(v2Run.updates.map((u) => u.type), v1Run.updates.map((u) => u.type), "the same updates reach the timeline");
  assert.ok(v2.connection.sessionOptions.options.length > 0, "v2 configuration reaches the options");
  // The richer session updates a v2 agent sends (title, notice, mode, usage) reach the timeline too.
  const notices = recorder();
  await v2.connection.prompt({ sessionId, prompt: [{ type: "text", text: "notice" }], handlers: notices.handlers, signal: new AbortController().signal });
  assert.deepEqual(notices.agentNotices.map((n) => n.level), ["info", "warning", "info", "error"]);
  assert.ok(v2Run.updates.some((u) => u.type === "usage"), "usage reaches the timeline");
});

// ---- Client terminals (row 3099) ----

test("terminals: capability is advertised only with a host; commands run after approval, with output, exit, kill and a folder limit", async (t) => {
  const none = await start(t);
  const initialize = (await none.received()).find((m) => m.method === "initialize");
  const capabilities = (initialize?.params ?? {}) as { clientCapabilities?: { terminal?: boolean } };
  assert.equal(capabilities.clientCapabilities?.terminal, false, "agents that do not use terminals behave as today");
  const refused = recorder();
  const noneSession = await none.connection.newSession(none.dir);
  await none.connection.prompt({ sessionId: noneSession, prompt: [{ type: "text", text: "terminal" }], handlers: refused.handlers, signal: new AbortController().signal });
  assert.match(refused.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), /terminal error -32601/u);

  const dir = await tempDir(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], cwd: dir,
    env: baseEnv(), installHint: "x", clientVersion: "test",
    terminal: { cwd: dir, baseEnv: { PATH: process.env.PATH ?? "" } },
  });
  t.after(() => connection.close());
  const sessionId = await connection.newSession(dir);
  const allow = recorder("allow_once");
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "terminal" }], handlers: allow.handlers, signal: new AbortController().signal });
  const text = allow.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join("");
  assert.match(text, /exit 3; output "from-terminal"; killed SIGKILL; outside -32602/u);
  assert.ok(allow.permissions.length >= 2, "every command was approved by the user first");
  assert.equal(allow.permissions[0]?.toolCall.kind, "execute");

  const denied = recorder("reject");
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "terminal" }], handlers: denied.handlers, signal: new AbortController().signal });
  assert.match(denied.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), /terminal error -32000 The user denied this command/u);
});

// ---- The agent's own sign-in (row 3097) ----

test("sign-in: lists the agent's methods and reports success only after the agent confirms", async (t) => {
  const dir = await tempDir(t);
  const open = (env: Record<string, string> = {}) =>
    openAgentSignIn({ agentId: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], cwd: dir, env: baseEnv(env), installHint: "x", clientVersion: "test" });
  const ok = await open();
  t.after(() => ok.close());
  assert.deepEqual(ok.methods, [{ id: "login", name: "Log in" }]);
  await ok.signIn("login", new AbortController().signal);
  await assert.rejects(ok.signIn("nope", new AbortController().signal), /offers no sign-in method named nope/u);
  const failing = await open({ FAKE_ACP_AUTH_FAIL: "1" });
  t.after(() => failing.close());
  await assert.rejects(failing.signIn("login", new AbortController().signal), /needs you to sign in|Sign-in failed/u);
  const slow = await open({ FAKE_ACP_AUTH_SLOW: "1" });
  t.after(() => slow.close());
  const cancel = new AbortController();
  const waiting = slow.signIn("login", cancel.signal);
  setTimeout(() => cancel.abort(), 100);
  await assert.rejects(waiting, /Sign-in was cancelled/u);
});

// ---- Mode-aware approvals, opt-in (row 3098) ----

test("approval policy: off by default; on, reads never wait and the mode decides edits, with a visible notice", async (t) => {
  const make = async (policy?: ExternalAgentApprovalPolicy) => {
    const dir = await tempDir(t);
    const connection = await AcpAgentConnection.start({
      agentId: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], cwd: dir,
      env: baseEnv(), installHint: "x", clientVersion: "test", ...(policy ? { approvalPolicy: () => policy } : {}),
    });
    t.after(() => connection.close());
    return { connection, dir };
  };
  const ask = async (policy?: ExternalAgentApprovalPolicy) => {
    const { connection, dir } = await make(policy);
    const run = recorder("reject");
    await connection.prompt({ sessionId: await connection.newSession(dir), prompt: [{ type: "text", text: "permission" }], handlers: run.handlers, signal: new AbortController().signal });
    return run;
  };
  // Default: always ask (the user's answer, reject, wins).
  const byDefault = await ask();
  assert.equal(byDefault.permissions.length, 1);
  // Enabled but "Ask": the same.
  assert.equal((await ask({ enabled: true, mode: "ask" })).permissions.length, 1);
  // Disabled policy object: still ask.
  assert.equal((await ask({ enabled: false, mode: "full" })).permissions.length, 1);
  // Accept edits: the agent's edit request is answered without waiting, with a visible notice.
  const edits = await ask({ enabled: true, mode: "acceptEdits" });
  assert.equal(edits.permissions.length, 0);
  assert.match(edits.notices.join("\n"), /approved "Edit notes.txt" automatically \(Accept edits\)/u);
  assert.match(edits.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), /verdict yes-once/u, "only a one-time allow was chosen");
  // Auto and Full access: approved with a notice naming the mode.
  assert.match((await ask({ enabled: true, mode: "full" })).notices.join("\n"), /\(Full access\)/u);
  assert.equal((await ask({ enabled: true, mode: "auto" })).permissions.length, 0);
});

// ---- Native sessions: list, fork, rollback (rows 3101, 3102) ----

test("native sessions: list follows paging and skips malformed entries; fork uses session/fork; rollback starts fresh and says so", async (t) => {
  const dir = await tempDir(t);
  const start = (env: Record<string, string>) => ({ agentId: "fake", title: "Fake Agent", command: process.execPath, args: [FAKE_AGENT], cwd: dir, env: baseEnv(env), installHint: "x", clientVersion: "test" });
  const sessions = await listAgentSessions(start({ FAKE_ACP_SESSIONS: "1" }), dir);
  assert.deepEqual(sessions.map((s) => [s.sessionId, s.title ?? null]), [["native-1", "First chat"], ["native-2", null], ["native-3", "Third"]]);
  await assert.rejects(listAgentSessions(start({}), dir), /does not list its sessions/u);

  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv({ FAKE_ACP_SESSIONS: "1" }), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const forked = await agent.forkSession!(dir);
  assert.deepEqual([forked.native, forked.acpSessionId], [true, "fake-session-1-fork"]);
  const rolled = await agent.rollbackSession!();
  assert.equal(rolled.native, false);
  assert.match(rolled.message, /does not support native rewind; it starts a fresh session\./u);
  assert.equal(agent.binding().acpSessionId, undefined);
  await agent.runTurn({ prompt: [{ type: "text", text: "again" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  assert.equal(agent.binding().acpSessionId, "fake-session-2", "the next turn opens a fresh native session");

  const plain = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv(), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => plain.close());
  await plain.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const none = await plain.forkSession!(dir);
  assert.equal(none.native, false);
  assert.match(none.message, /cannot fork its own session/u);
});

test("options: discovery opens the session without a prompt, the menu can be used, and the first turn reuses that session", async (t) => {
  const dir = await tempDir(t);
  const log = join(dir, "agent.log");
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv({ FAKE_ACP_LOG: log, FAKE_ACP_OPTIONS: "1" }), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  const view = await agent.discoverSessionOptions();
  assert.deepEqual(view.options.map((o) => o.id), ["model", "effort"]);
  const methods = async () => (await readFile(log, "utf8")).trim().split("\n").map((l) => (JSON.parse(l) as { method?: string }).method);
  assert.equal((await methods()).includes("session/prompt"), false, "no prompt is sent by discovery");
  const changed = await agent.setSessionOption("model", "fast");
  assert.equal(changed.options.find((o) => o.id === "model")?.currentValue, "fast");
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const all = await methods();
  assert.equal(all.filter((m) => m === "session/new").length, 1, "the first turn used the discovered session");
  assert.equal(all.filter((m) => m === "initialize").length, 1, "one agent process served discovery and the turn");
  const worktree = new AcpExternalAgent({
    binding: { version: 1, agentId: "fake", title: "Fake Agent", useWorktree: true },
    workspacePath: dir,
    resolveLaunch: async () => ({ command: process.execPath, args: [FAKE_AGENT], env: baseEnv({ FAKE_ACP_LOG: log }), installHint: "x" }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => worktree.close());
  await assert.rejects(worktree.discoverSessionOptions(), /worktree exists/u);
});
