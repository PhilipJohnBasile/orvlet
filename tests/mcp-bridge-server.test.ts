// Run with: pnpm exec tsx --test tests/mcp-bridge-server.test.ts
// specs/mcp-server-mode.md: Main's side of "Use Orvlet from other apps" on a real Unix socket:
// private folder, socket and bridge file modes, the token check and lockout, request validation,
// the in-flight and line limits, the relay to windows, the "start a task?" confirmation (confirmed,
// declined, timed out), turning off, the snippet, and that no log line carries the token. The CLI's
// own bridge client is the client.
import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpBridgeState, McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import {
  McpBridgeController,
  type McpBridgeSendConfirmation,
  type McpBridgeStartConfirmation,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { describeMcpBridgeSendSheet, describeMcpBridgeStartSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { buildMcpBridgeSnippet, buildMcpServeCommand } from "../packages/desktop/src/main/mcpBridge/mcpBridgeSnippet.ts";
import {
  McpBridgeClientError,
  callMcpBridge,
} from "../apps/orvlet-cli/packages/cli/src/mcp-serve/bridge-client.ts";

const CLIENT = { name: "Claude", version: "1.0" };

type WindowAnswer = (request: McpBridgeWindowRequest) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } } | null;

interface Harness {
  controller: McpBridgeController;
  bridgeFile: string;
  socketPath: string;
  userData: string;
  logs: string[];
  states: McpBridgeState[];
  windowRequests: McpBridgeWindowRequest[];
  confirmations: McpBridgeStartConfirmation[];
  sendConfirmations: McpBridgeSendConfirmation[];
  setConfirm(answer: (signal: AbortSignal) => Promise<boolean>): void;
  setWindowAnswer(windowId: number, answer: WindowAnswer): void;
}

const TASK = {
  taskId: "task-1",
  title: "Fix it",
  status: "running",
  canStop: true,
  canReply: false,
  olderItemsOmitted: false,
  pending: null,
  items: [],
};

function defaultWindow(windowId: number): WindowAnswer {
  return (request) => {
    switch (request.method) {
      case "capabilities":
        return { ok: true, result: { knowledgeSearch: false } };
      case "workspaces.list":
        return {
          ok: true,
          result: {
            workspaces:
              windowId === 1
                ? [{ name: "app", workspace: "/work/app", remote: false, noProject: false }]
                : [
                    { name: "app", workspace: "/work/app", remote: false, noProject: false },
                    { name: "api", workspace: "remote:ssh:box:/work/api", remote: true, noProject: false },
                  ],
          },
        };
      case "tasks.list":
        return {
          ok: true,
          result: {
            tasks: [{ taskId: `task-${windowId}`, title: "t", project: "app", workspace: "/work/app", remote: false, status: "done", since: 1 }],
          },
        };
      case "tasks.read":
        return windowId === 2 && (request.params as { taskId: string }).taskId === "task-1"
          ? { ok: true, result: { task: TASK } }
          : { ok: false, error: { code: "not_found", message: "not here" } };
      case "tasks.start":
        return { ok: true, result: { taskId: "new-task", workspace: (request.params as { workspace: string }).workspace } };
      case "worktrees.create":
        return { ok: true, result: { path: "/work/app-wt", branch: "orvlet/worktree" } };
      case "models.list":
        return { ok: true, result: { models: [] } };
      case "tasks.send":
        return { ok: true, result: { taskId: (request.params as { taskId: string }).taskId } };
      default:
        return { ok: false, error: { code: "unavailable", message: "no" } };
    }
  };
}

async function startHarness(t: TestContext, options: { confirmTimeoutMs?: number } = {}): Promise<Harness> {
  const userData = await mkdtemp(join(tmpdir(), "orvlet-mcpb-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(userData, tmpdir());
  const logs: string[] = [];
  const states: McpBridgeState[] = [];
  const windowRequests: McpBridgeWindowRequest[] = [];
  const confirmations: McpBridgeStartConfirmation[] = [];
  const sendConfirmations: McpBridgeSendConfirmation[] = [];
  const answers = new Map<number, WindowAnswer>([
    [1, defaultWindow(1)],
    [2, defaultWindow(2)],
  ]);
  let confirm: (signal: AbortSignal) => Promise<boolean> = async () => true;
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => [1, 2],
    send: (windowId, request) => {
      windowRequests.push(request);
      const answer = answers.get(windowId)?.(request);
      if (answer) setImmediate(() => relay.resolve(windowId, { requestId: request.requestId, ...answer } as never));
      return true;
    },
    timeoutMs: 2_000,
  });
  const record = (...args: unknown[]) => logs.push(JSON.stringify(args));
  const controller = new McpBridgeController({
    storePath: join(userData, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: record, warn: record },
    onStateChanged: (state) => states.push(state),
    resolveSnippet: async () => ({
      snippet: buildMcpBridgeSnippet({ command: "/Applications/Orvlet.app/Contents/MacOS/Orvlet", args: ["/r/orvlet.cjs", "app-server", "--stdio"], env: { ELECTRON_RUN_AS_NODE: "1" } }, paths.bridgeFile),
    }),
    confirmStart: async (_windowId, request, signal) => {
      confirmations.push(request);
      return confirm(signal);
    },
    confirmSend: async (_windowId, request, signal) => {
      sendConfirmations.push(request);
      return confirm(signal);
    },
    ...(options.confirmTimeoutMs ? { confirmTimeoutMs: options.confirmTimeoutMs } : {}),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  return {
    controller,
    bridgeFile: paths.bridgeFile,
    socketPath: paths.socketPath,
    userData,
    logs,
    states,
    windowRequests,
    confirmations,
    sendConfirmations,
    setConfirm: (answer) => {
      confirm = answer;
    },
    setWindowAnswer: (windowId, answer) => answers.set(windowId, answer),
  };
}

function call<M extends Parameters<typeof callMcpBridge>[0]>(h: Harness, method: M, params: Parameters<typeof callMcpBridge<M>>[1]) {
  return callMcpBridge(method, params, { bridgeFilePath: h.bridgeFile, client: CLIENT, timeoutMs: 10_000 });
}

async function rejection(promise: Promise<unknown>): Promise<McpBridgeClientError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof McpBridgeClientError, String(error));
    return error;
  }
  assert.fail("expected a refusal");
}

/** Sends raw lines on a fresh connection and collects every line Main sends until it closes. */
function rawExchange(socketPath: string, lines: string[], waitMs = 300): Promise<string[]> {
  return new Promise((resolve) => {
    const received: string[] = [];
    let buffer = "";
    const socket = createConnection({ path: socketPath });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      for (const line of lines) socket.write(line);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        received.push(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    const done = () => resolve(received);
    socket.on("close", done);
    socket.on("error", done);
    setTimeout(() => {
      socket.destroy();
    }, waitMs);
  });
}

test("the socket goes to the temporary folder only when the user data path is too long", () => {
  const short = resolveMcpBridgePaths("/Users/me/Library/Application Support/Orvlet", "/tmp");
  assert.equal(short.socketPath, "/Users/me/Library/Application Support/Orvlet/mcp-bridge/bridge.sock");
  assert.equal(short.socketDir, short.dir);
  const long = resolveMcpBridgePaths(`/private/tmp/${"x".repeat(120)}/userdata`, "/var/folders/T");
  assert.match(long.socketPath, /^\/var\/folders\/T\/orvlet-mcp-[0-9a-f]{16}\/bridge\.sock$/u);
  assert.equal(long.bridgeFile, `/private/tmp/${"x".repeat(120)}/userdata/mcp-bridge/bridge.json`);
});

test("off by default: nothing listens and no bridge file exists", async (t) => {
  const h = await startHarness(t);
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().status, "off");
  await assert.rejects(stat(h.bridgeFile));
  const refused = await rejection(call(h, "tasks.list", {}));
  assert.equal(refused.code, "not_running");
});

test("turning on creates a private folder, socket and bridge file; the state never carries the token", async (t) => {
  const h = await startHarness(t);
  const state = await h.controller.configure({ enabled: true });
  assert.equal(state.status, "listening");
  const dirMode = (await stat(join(h.userData, "mcp-bridge"))).mode & 0o777;
  assert.equal(dirMode, 0o700);
  assert.equal((await lstat(h.socketPath)).mode & 0o777, 0o600);
  assert.ok((await lstat(h.socketPath)).isSocket());
  assert.equal((await stat(h.bridgeFile)).mode & 0o777, 0o600);
  const file = JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string; socketPath: string; version: number };
  assert.equal(file.version, 1);
  assert.equal(file.socketPath, h.socketPath);
  assert.ok(file.token.length >= 32);
  const serializedStates = JSON.stringify(h.states);
  assert.ok(!serializedStates.includes(file.token), "no state carries the token");
  assert.match(state.snippet ?? "", /"mcp",\s*"serve"/u);
  assert.match(state.snippet ?? "", /ORVLET_MCP_BRIDGE_FILE/u);
  assert.ok(!(state.snippet ?? "").includes(file.token));
  const stored = JSON.parse(await readFile(join(h.userData, "home", "mcp-bridge.json"), "utf8"));
  assert.deepEqual(stored, { version: 1, enabled: true });
});

test("requests are relayed to windows and merged", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const workspaces = await call(h, "workspaces.list", {});
  assert.deepEqual(
    workspaces.workspaces.map((entry) => entry.workspace),
    ["/work/app", "remote:ssh:box:/work/api"],
  );
  const tasks = await call(h, "tasks.list", {});
  assert.deepEqual(tasks.tasks.map((task) => task.taskId), ["task-1", "task-2"]);
  const read = await call(h, "tasks.read", { taskId: "task-1" });
  assert.equal(read.task.taskId, "task-1");
  const missing = await rejection(call(h, "tasks.read", { taskId: "nope" }));
  assert.equal(missing.code, "not_found");
  const capabilities = await call(h, "capabilities", {});
  assert.equal(capabilities.knowledgeSearch, false);
});

test("a task starts only after the user confirms it, in Ask before changes or Plan", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });

  const started = await call(h, "tasks.start", { workspace: "/work/app", prompt: "Fix the tests", mode: "ask" });
  assert.deepEqual(started, { taskId: "new-task", workspace: "/work/app" });
  assert.equal(h.confirmations.length, 1);
  assert.deepEqual(h.confirmations[0], {
    client: CLIENT,
    projectName: "app",
    workspace: "/work/app",
    mode: "ask",
    prompt: "Fix the tests",
  });
  const startRequests = () => h.windowRequests.filter((request) => request.method === "tasks.start");
  assert.equal(startRequests().length, 1);

  h.setConfirm(async () => false);
  const declined = await rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "Again", mode: "plan" }));
  assert.equal(declined.code, "refused");
  assert.match(declined.message, /did not start the task/u);
  assert.equal(startRequests().length, 1, "a declined start reaches no window");

  const unknown = await rejection(call(h, "tasks.start", { workspace: "/work/other", prompt: "x", mode: "ask" }));
  assert.equal(unknown.code, "not_found");
  assert.equal(h.confirmations.length, 2, "no confirmation for a project that is not open");

  // A path never matches a remote workspace identity.
  const byPath = await rejection(call(h, "tasks.start", { workspace: "/work/api", prompt: "x", mode: "ask" }));
  assert.equal(byPath.code, "not_found");

  const yolo = await rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "x", mode: "yolo" } as never));
  assert.equal(yolo.code, "invalid_params");
  assert.equal(h.confirmations.length, 2, "an invalid mode never reaches the confirmation");
});

test("a thread start carries its provider, model and worktree into the confirmation and the window", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const started = await call(h, "tasks.start", {
    workspace: "/work/app",
    prompt: "Fix the parser",
    mode: "ask",
    provider: "local-a",
    model: "a-1",
    worktree: true,
  });
  assert.deepEqual(started, { taskId: "new-task", workspace: "/work/app" });
  assert.deepEqual(h.confirmations[0], {
    client: CLIENT,
    projectName: "app",
    workspace: "/work/app",
    mode: "ask",
    prompt: "Fix the parser",
    provider: "local-a",
    model: "a-1",
    worktree: true,
  });
  const request = h.windowRequests.find((entry) => entry.method === "tasks.start");
  assert.deepEqual(request?.params, {
    workspace: "/work/app",
    prompt: "Fix the parser",
    mode: "ask",
    provider: "local-a",
    model: "a-1",
    worktree: true,
  });
});

test("worktrees.create is relayed to the window that holds the project", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const created = await call(h, "worktrees.create", { workspace: "/work/app", title: "fix-it" });
  assert.deepEqual(created, { path: "/work/app-wt", branch: "orvlet/worktree" });
  const request = h.windowRequests.find((entry) => entry.method === "worktrees.create");
  assert.deepEqual(request?.params, { workspace: "/work/app", title: "fix-it" });
});

test("orvlet send: a message reaches the task's window only after the user confirms it", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const sendRequests = () => h.windowRequests.filter((request) => request.method === "tasks.send");

  const sent = await call(h, "tasks.send", { taskId: "task-2", text: "Also update the docs" });
  assert.deepEqual(sent, { taskId: "task-2" });
  assert.deepEqual(h.sendConfirmations[0], {
    client: CLIENT,
    taskId: "task-2",
    taskTitle: "t",
    projectName: "app",
    text: "Also update the docs",
  });
  assert.equal(sendRequests().length, 1);
  assert.deepEqual(sendRequests()[0]?.params, { taskId: "task-2", text: "Also update the docs" });

  h.setConfirm(async () => false);
  const declined = await rejection(call(h, "tasks.send", { taskId: "task-1", text: "x" }));
  assert.equal(declined.code, "refused");
  assert.match(declined.message, /did not send the message/u);
  assert.equal(sendRequests().length, 1, "a declined message reaches no window");

  const unknown = await rejection(call(h, "tasks.send", { taskId: "task-9", text: "x" }));
  assert.equal(unknown.code, "not_found");
  assert.equal(h.sendConfirmations.length, 2, "no confirmation for a task no window lists");

  const empty = await rejection(call(h, "tasks.send", { taskId: "task-1", text: "   " }));
  assert.equal(empty.code, "invalid_params");
});

test("orvlet send: an unanswered message times out; the sheet names the task and shortens long text", async (t) => {
  const h = await startHarness(t, { confirmTimeoutMs: 100 });
  await h.controller.configure({ enabled: true });
  h.setConfirm(
    (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })),
  );
  const refused = await rejection(call(h, "tasks.send", { taskId: "task-1", text: "x" }));
  assert.equal(refused.code, "refused");
  assert.match(refused.message, /Nobody confirmed the message/u);
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.send").length, 0);

  const sheet = describeMcpBridgeSendSheet({
    client: { name: "orvlet send", version: "1" },
    taskId: "task-1",
    taskTitle: "Fix the build",
    projectName: "app",
    text: `${"b".repeat(2_000)}TAIL`,
  });
  assert.equal(sheet.message, "An app that calls itself “orvlet send” wants to send a message to “Fix the build” in app");
  assert.match(sheet.detail, /keeps its current mode/u);
  assert.doesNotMatch(sheet.detail, /TAIL/u);
  assert.match(sheet.detail, /2,004 characters/u);
});

test("an unanswered confirmation times out and starts nothing", async (t) => {
  const h = await startHarness(t, { confirmTimeoutMs: 100 });
  await h.controller.configure({ enabled: true });
  h.setConfirm(
    (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })),
  );
  const refused = await rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "x", mode: "ask" }));
  assert.equal(refused.code, "refused");
  assert.match(refused.message, /Nobody confirmed/u);
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.start").length, 0);
});

test("wrong tokens are refused, and repeated failures lock the bridge for a minute", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const token = (JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string }).token;
  const hello = (value: string) => `${JSON.stringify({ type: "hello", version: 1, token: value, client: CLIENT })}\n`;
  const first = await rawExchange(h.socketPath, [hello("wrong-token")]);
  assert.equal(JSON.parse(first[0] ?? "{}").code, "unauthorized");
  for (let attempt = 0; attempt < 9; attempt += 1) await rawExchange(h.socketPath, [hello(`wrong-${attempt}`)], 100);
  const locked = await rawExchange(h.socketPath, [hello(token)]);
  assert.equal(JSON.parse(locked[0] ?? "{}").code, "busy", "even the right token waits out the lockout");
  assert.ok(!h.logs.some((line) => line.includes(token)), "no log line carries the token");
  assert.ok(!h.logs.some((line) => line.includes("wrong-token")), "no log line carries a presented token");
});

test("a refused connection reads nothing more: one hello attempt per connection", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const token = (JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string }).token;
  const hello = (value: string) => `${JSON.stringify({ type: "hello", version: 1, token: value, client: CLIENT })}\n`;
  // Twelve guesses and then the right token, all in one write on one connection.
  const guesses = Array.from({ length: 12 }, (_, index) => hello(`guess-${index}`)).join("");
  const received = await rawExchange(h.socketPath, [guesses + hello(token)]);
  assert.deepEqual(received.map((line) => JSON.parse(line).type), ["error"], "only the first line is answered");
  const refusals = h.logs.filter((line) => line.includes("refused a connection without a valid hello")).length;
  assert.equal(refusals, 1, "later lines of a refused connection are not tried");
  // One refused connection is one failure, so the right token still works on a new connection.
  const welcome = await rawExchange(h.socketPath, [hello(token)]);
  assert.equal(JSON.parse(welcome[0] ?? "{}").type, "welcome");
});

test("requests before hello, oversized lines and unknown methods are refused", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const token = (JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string }).token;
  const noHello = await rawExchange(h.socketPath, [`${JSON.stringify({ type: "request", id: "1", method: "tasks.list" })}\n`]);
  assert.equal(JSON.parse(noHello[0] ?? "{}").code, "unauthorized");
  const hello = `${JSON.stringify({ type: "hello", version: 1, token, client: CLIENT })}\n`;
  const big = await rawExchange(h.socketPath, [hello, `${"x".repeat(135 * 1024)}\n`]);
  assert.equal(JSON.parse(big.at(-1) ?? "{}").code, "invalid_request");
  const unknown = await rawExchange(h.socketPath, [hello, `${JSON.stringify({ type: "request", id: "9", method: "settings.write", params: {} })}\n`]);
  const answer = JSON.parse(unknown.at(-1) ?? "{}");
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, "invalid_request");
});

test("at most four requests are in flight per connection", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const token = (JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string }).token;
  // Window 1 never answers task reads, so they stay in flight until the relay timeout.
  h.setWindowAnswer(1, (request) => (request.method === "tasks.read" ? null : defaultWindow(1)(request)));
  const hello = `${JSON.stringify({ type: "hello", version: 1, token, client: CLIENT })}\n`;
  const requests = Array.from({ length: 5 }, (_, index) =>
    `${JSON.stringify({ type: "request", id: String(index + 1), method: "tasks.read", params: { taskId: "task-1" } })}\n`,
  );
  const lines = await rawExchange(h.socketPath, [hello, ...requests], 400);
  const busy = lines.map((line) => JSON.parse(line)).filter((line) => line.type === "response" && line.error?.code === "busy");
  assert.equal(busy.length, 1);
  assert.equal(busy[0].id, "5");
});

test("turning off fails waiting requests and removes the socket and the bridge file", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  h.setConfirm((signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })));
  const pending = rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "x", mode: "ask" }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const state = await h.controller.configure({ enabled: false });
  assert.equal(state.status, "off");
  const refused = await pending;
  assert.ok(["unavailable", "refused"].includes(refused.code));
  await assert.rejects(stat(h.bridgeFile));
  await assert.rejects(lstat(h.socketPath));
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.start").length, 0);
  const after = await rejection(call(h, "tasks.list", {}));
  assert.equal(after.code, "not_running");
});

test("the snippet runs the app's own agent command with mcp serve", () => {
  assert.deepEqual(
    buildMcpServeCommand({
      command: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
      args: ["/Applications/Orvlet.app/Contents/Resources/orvlet/orvlet.cjs", "app-server", "--stdio", "--surface", "desktop"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    }),
    {
      command: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
      args: ["/Applications/Orvlet.app/Contents/Resources/orvlet/orvlet.cjs", "mcp", "serve"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  assert.deepEqual(buildMcpServeCommand({ command: "/repo/node_modules/.bin/tsx", args: ["/repo/cli/src/main.ts", "app-server", "--stdio"] }), {
    command: "/repo/node_modules/.bin/tsx",
    args: ["/repo/cli/src/main.ts", "mcp", "serve"],
    env: {},
  });
  const snippet = JSON.parse(buildMcpBridgeSnippet({ command: "/bin/orvlet", args: ["app-server", "--stdio"] }, "/u/mcp-bridge/bridge.json"));
  assert.deepEqual(snippet, {
    mcpServers: { orvlet: { command: "/bin/orvlet", args: ["mcp", "serve"], env: { ORVLET_MCP_BRIDGE_FILE: "/u/mcp-bridge/bridge.json" } } },
  });
});

test("pending start confirmations are capped: one per connection, three in total", async (t) => {
  const h = await startHarness(t, { confirmTimeoutMs: 5_000 });
  await h.controller.configure({ enabled: true });
  const token = (JSON.parse(await readFile(h.bridgeFile, "utf8")) as { token: string }).token;
  // Nobody answers the sheet while the test runs.
  h.setConfirm((signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })));
  const hello = `${JSON.stringify({ type: "hello", version: 1, token, client: CLIENT })}\n`;
  const start = (id: string) =>
    `${JSON.stringify({ type: "request", id, method: "tasks.start", params: { workspace: "/work/app", prompt: `p${id}`, mode: "ask" } })}\n`;

  // Two starts on one connection: the second is refused at once.
  const sameConnection = await rawExchange(h.socketPath, [hello, start("1"), start("2")], 400);
  const refusedSecond = sameConnection.map((line) => JSON.parse(line)).find((line) => line.type === "response" && line.id === "2");
  assert.equal(refusedSecond?.error?.code, "busy");
  assert.match(refusedSecond?.error?.message ?? "", /already waiting/u);

  // Three separate connections wait; a fourth is refused.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const waiting = [1, 2, 3].map(() => rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "wait", mode: "ask" })));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const fourth = await rejection(call(h, "tasks.start", { workspace: "/work/app", prompt: "one more", mode: "ask" }));
  assert.equal(fourth.code, "busy");
  assert.match(fourth.message, /at most 3/u);
  assert.ok(h.confirmations.filter((request) => request.prompt === "one more").length === 0, "no sheet for a refused start");
  await h.controller.configure({ enabled: false });
  await Promise.all(waiting);
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.start").length, 0);
});

test("tasks.start and tasks.send forward outputSchema, note it on the sheet, and reject oversized schemas", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: true });
  const schema = {
    type: "object",
    required: ["ok"],
    additionalProperties: false,
    properties: { ok: { type: "boolean" } },
  };

  const started = await call(h, "tasks.start", {
    workspace: "/work/app",
    prompt: "Check health",
    mode: "plan",
    outputSchema: schema,
  });
  assert.deepEqual(started, { taskId: "new-task", workspace: "/work/app" });
  assert.equal(h.confirmations[0]?.hasOutputSchema, true);
  assert.match(describeMcpBridgeStartSheet(h.confirmations[0]!).detail, /Structured output: a JSON Schema is attached/u);
  const startReq = h.windowRequests.find((entry) => entry.method === "tasks.start");
  assert.deepEqual(startReq?.params, {
    workspace: "/work/app",
    prompt: "Check health",
    mode: "plan",
    outputSchema: schema,
  });

  const sent = await call(h, "tasks.send", {
    taskId: "task-2",
    text: "Return status",
    outputSchema: schema,
  });
  assert.deepEqual(sent, { taskId: "task-2" });
  assert.equal(h.sendConfirmations[0]?.hasOutputSchema, true);
  assert.match(describeMcpBridgeSendSheet(h.sendConfirmations[0]!).detail, /Structured output: a JSON Schema is attached/u);

  const huge = await rejection(
    call(h, "tasks.start", {
      workspace: "/work/app",
      prompt: "Huge",
      mode: "ask",
      outputSchema: { type: "object", description: "x".repeat(33_000) },
    }),
  );
  assert.equal(huge.code, "invalid_params");
  assert.equal(h.confirmations.length, 1, "oversized schema never reaches confirmation");
});
