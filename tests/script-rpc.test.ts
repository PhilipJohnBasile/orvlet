// Run with: pnpm exec tsx --test tests/script-rpc.test.ts
// specs/script-rpc.md: `orvlet rpc` against Main's real bridge listener (McpBridgeController on a
// real Unix socket, a relay answering as a window): JSON-RPC 2.0 framing and errors, local params
// validation, the confirmation for tasks.start, tasks.watch notifications, `call` and `watch` exit
// codes, "not running" when the switch is off, and that the token is never printed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { runRpcCommand } from "../apps/orvlet-cli/packages/cli/src/rpc-command.ts";

type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

function detail(status: string, extra: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    title: "Fix it",
    status,
    canStop: status === "running",
    canReply: false,
    olderItemsOmitted: false,
    pending: null,
    items: status === "done" ? [{ kind: "assistant", id: 1, text: "All fixed.", streaming: false, at: 1 }] : [],
    ...extra,
  };
}

interface Harness {
  bridgeFile: string;
  token: string;
  controller: McpBridgeController;
  windowRequests: McpBridgeWindowRequest[];
  confirmations: string[];
  setConfirm(answer: boolean): void;
  setAnswer(answer: (request: McpBridgeWindowRequest) => Answer): void;
}

async function startHarness(t: TestContext): Promise<Harness> {
  const userData = await mkdtemp(join(tmpdir(), "orvlet-rpc-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(userData, tmpdir());
  const windowRequests: McpBridgeWindowRequest[] = [];
  const confirmations: string[] = [];
  let confirm = true;
  let answer: (request: McpBridgeWindowRequest) => Answer = () => ({ ok: false, error: { code: "unavailable", message: "no" } });
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => [1],
    send: (windowId, request) => {
      windowRequests.push(request);
      const reply = answer(request);
      setImmediate(() => relay.resolve(windowId, { requestId: request.requestId, ...reply } as never));
      return true;
    },
    timeoutMs: 2_000,
  });
  const noop = () => {};
  const controller = new McpBridgeController({
    storePath: join(userData, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: noop, warn: noop },
    onStateChanged: noop,
    resolveSnippet: async () => ({ error: "not needed" }),
    confirmStart: async (_windowId, request) => {
      confirmations.push(`start:${request.prompt}`);
      return confirm;
    },
    confirmSend: async (_windowId, request) => {
      confirmations.push(`send:${request.text}`);
      return confirm;
    },
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  await controller.configure({ enabled: true });
  const token = JSON.parse(await readFile(paths.bridgeFile, "utf8")).token as string;
  return {
    bridgeFile: paths.bridgeFile,
    token,
    controller,
    windowRequests,
    confirmations,
    setConfirm: (value) => {
      confirm = value;
    },
    setAnswer: (next) => {
      answer = next;
    },
  };
}

async function runRpc(argv: string[], options: { stdin?: string; bridgeFile: string }) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += String(chunk)));
  stderr.on("data", (chunk) => (err += String(chunk)));
  const code = await runRpcCommand({
    argv: [...argv, "--bridge-file", options.bridgeFile],
    stdin: Readable.from(options.stdin === undefined ? [] : [options.stdin]),
    stdout,
    stderr,
    env: {},
    version: "test",
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
  });
  const lines = out
    .split("\n")
    .filter((line) => line.startsWith("{\""))
    .map((line) => JSON.parse(line));
  return { code, out, err, lines };
}

function windowAnswers(): (request: McpBridgeWindowRequest) => Answer {
  let reads = 0;
  return (request) => {
    switch (request.method) {
      case "workspaces.list":
        return { ok: true, result: { workspaces: [{ name: "app", workspace: "/work/app", remote: false, noProject: false }] } };
      case "tasks.start":
        return { ok: true, result: { taskId: "task-1", workspace: (request.params as { workspace: string }).workspace } };
      case "tasks.read": {
        reads += 1;
        const status = reads === 1 ? "running" : reads === 2 ? "running" : reads === 3 ? "approval" : "done";
        return {
          ok: true,
          result: {
            task: detail(
              status,
              status === "approval"
                ? { pending: { kind: "approval", interactionId: "i1", title: "Run pnpm test?", canApprove: true, needsMac: false, canDeny: true } }
                : {},
            ),
          },
        };
      }
      default:
        return { ok: false, error: { code: "unavailable", message: "no" } };
    }
  };
}

test("stdio: JSON-RPC 2.0 requests reach Main's bridge; errors are JSON-RPC errors", async (t) => {
  const h = await startHarness(t);
  h.setAnswer(windowAnswers());
  const input = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "workspaces.list" }),
    JSON.stringify({ jsonrpc: "2.0", id: "discover", method: "rpc.discover" }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tasks.start", params: { workspace: "/work/app", prompt: "Fix the tests", mode: "yolo" } }),
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "context.publish", params: {} }),
    JSON.stringify([{ jsonrpc: "2.0", id: 5, method: "capabilities" }]),
    "{not json",
    JSON.stringify({ jsonrpc: "2.0", method: "workspaces.list" }),
    JSON.stringify({ id: 8, method: "workspaces.list" }),
    JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tasks.start", params: { workspace: "/work/app", prompt: "Fix the tests", mode: "ask" } }),
  ].join("\n");
  const run = await runRpc(["stdio"], { stdin: `${input}\n`, bridgeFile: h.bridgeFile });
  assert.equal(run.code, 0, run.err);
  const byId = new Map(run.lines.map((line) => [line.id, line]));
  assert.ok(run.lines.every((line) => line.jsonrpc === "2.0"));
  assert.deepEqual(byId.get(1)?.result, { workspaces: [{ name: "app", workspace: "/work/app", remote: false, noProject: false }] });
  const methods = (byId.get("discover")!.result as { methods: Array<{ name: string; params: { type?: string } }> }).methods;
  assert.ok(methods.some((method) => method.name === "tasks.watch"));
  assert.equal(methods.find((method) => method.name === "tasks.start")?.params.type, "object");
  // Invalid params are refused locally: Full access is never a mode a script can ask for.
  assert.equal(byId.get(3)?.error.code, -32602);
  assert.match(byId.get(3)?.error.message, /mode/);
  assert.equal(byId.get(4)?.error.code, -32601, "IDE methods are not offered");
  const nullIdErrors = run.lines.filter((line) => line.id === null).map((line) => line.error.code).sort();
  assert.deepEqual(nullIdErrors, [-32700, -32600].sort(), "a parse error and a batch refusal");
  assert.equal(byId.get(8)?.error.code, -32600);
  assert.equal(run.lines.filter((line) => line.id === undefined).length, 0, "a notification is not answered");
  // The confirmed start went through Main's confirmation, in Ask before changes.
  assert.deepEqual(byId.get(9)?.result, { taskId: "task-1", workspace: "/work/app" });
  assert.deepEqual(h.confirmations, ["start:Fix the tests"]);
  const start = h.windowRequests.find((request) => request.method === "tasks.start");
  assert.equal((start!.params as { mode: string }).mode, "ask");
  // workspaces.list reached the window three times: the answered request, the notification (run but
  // not answered) and Main's own project lookup for the confirmed start.
  assert.equal(h.windowRequests.filter((request) => request.method === "workspaces.list").length, 3);
  assert.ok(!run.out.includes(h.token) && !run.err.includes(h.token), "the token is never printed");
});

test("stdio: a declined start is a JSON-RPC error with the bridge code", async (t) => {
  const h = await startHarness(t);
  h.setAnswer(windowAnswers());
  h.setConfirm(false);
  const run = await runRpc(["stdio"], {
    stdin: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks.start", params: { workspace: "/work/app", prompt: "Delete it", mode: "plan" } })}\n`,
    bridgeFile: h.bridgeFile,
  });
  assert.equal(run.lines[0].error.code, -32003);
  assert.equal(run.lines[0].error.data.code, "refused");
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.start").length, 0, "nothing was started");
});

test("stdio: tasks.watch streams status notifications until the task settles", async (t) => {
  const h = await startHarness(t);
  h.setAnswer(windowAnswers());
  const run = await runRpc(["stdio"], {
    stdin: `${JSON.stringify({ jsonrpc: "2.0", id: "w", method: "tasks.watch", params: { taskId: "task-1", intervalMs: 1000 } })}\n`,
    bridgeFile: h.bridgeFile,
  });
  const notifications = run.lines.filter((line) => line.method === "tasks.status");
  assert.deepEqual(
    notifications.map((line) => [line.params.requestId, line.params.status, line.params.pending?.title ?? null]),
    [
      ["w", "running", null],
      ["w", "approval", "Run pnpm test?"],
      ["w", "done", null],
    ],
  );
  const final = run.lines.find((line) => line.id === "w");
  assert.equal(final.result.status, "done");
  assert.equal(final.result.result, "All fixed.");
  assert.equal(h.windowRequests.filter((request) => request.method === "tasks.read").length, 4);
});

test("call and watch: exit codes and output", async (t) => {
  const h = await startHarness(t);
  h.setAnswer(windowAnswers());
  const listed = await runRpc(["call", "workspaces.list"], { bridgeFile: h.bridgeFile });
  assert.equal(listed.code, 0, listed.err);
  assert.equal(JSON.parse(listed.out).workspaces[0].workspace, "/work/app");
  const invalid = await runRpc(["call", "tasks.read", "{}"], { bridgeFile: h.bridgeFile });
  assert.equal(invalid.code, 1);
  assert.match(invalid.err, /Invalid params for tasks\.read/);
  const watched = await runRpc(["watch", "task-1"], { bridgeFile: h.bridgeFile });
  assert.equal(watched.code, 0, watched.err);
  assert.deepEqual(
    watched.lines.map((line) => [line.type, line.status]),
    [
      ["status", "running"],
      ["status", "approval"],
      ["status", "done"],
      ["settled", "done"],
    ],
  );
  h.setAnswer(() => ({ ok: true, result: { task: detail("running") } }));
  const timedOut = await runRpc(["watch", "task-1", "--timeout", "1"], { bridgeFile: h.bridgeFile });
  assert.equal(timedOut.code, 2);
  assert.match(timedOut.err, /did not settle in time/);
});

test("switch off: every request says Orvlet is not reachable; nothing is done", async (t) => {
  const h = await startHarness(t);
  await h.controller.configure({ enabled: false });
  const run = await runRpc(["stdio"], {
    stdin: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "workspaces.list" })}\n`,
    bridgeFile: h.bridgeFile,
  });
  assert.equal(run.lines[0].error.code, -32010);
  assert.match(run.lines[0].error.message, /Use Orvlet from other apps/);
  const call = await runRpc(["call", "workspaces.list"], { bridgeFile: h.bridgeFile });
  assert.equal(call.code, 1);
  assert.equal(h.windowRequests.length, 0);
});

test("stdio: watches do not hold request slots and have their own budget", async (t) => {
  const h = await startHarness(t);
  let reads = 0;
  h.setAnswer((request) => {
    if (request.method === "workspaces.list") {
      return { ok: true, result: { workspaces: [{ name: "app", workspace: "/work/app", remote: false, noProject: false }] } };
    }
    reads += 1;
    // Settles only after many polls, so the watches are still running when the list is asked for.
    return { ok: true, result: { task: detail(reads > 40 ? "done" : "running") } };
  });
  const watch = (id: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "tasks.watch", params: { taskId: "task-1", intervalMs: 1000 } });
  const input = [watch("w1"), watch("w2"), watch("w3"), watch("w4"), watch("w5"), JSON.stringify({ jsonrpc: "2.0", id: "list", method: "workspaces.list" })].join("\n");
  const run = await runRpc(["stdio"], { stdin: `${input}\n`, bridgeFile: h.bridgeFile });
  const byId = new Map(run.lines.filter((line) => line.id !== undefined).map((line) => [line.id, line]));
  assert.equal(byId.get("w5")?.error.code, -32006, "a fifth watch is refused");
  assert.match(byId.get("w5")?.error.message, /Too many watches/u);
  assert.ok(byId.get("list")?.result, "a request still runs while four watches wait");
  const order = run.lines.filter((line) => line.id !== undefined).map((line) => line.id);
  assert.ok(order.indexOf("list") < order.indexOf("w1"), "the list was answered before the watches settled");
  for (const id of ["w1", "w2", "w3", "w4"]) assert.equal(byId.get(id)?.result.status, "done");
});
