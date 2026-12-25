// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/mcp-bridge-read-receipt.row1840.test.ts
// Read-state receipts for the CLI and protocol clients (ledger row 1840; specs/task-quick-actions.md,
// "Read-state receipts", specs/script-rpc.md): `orvlet read-state` and the JSON-RPC methods
// `tasks.readReceipt` / `tasks.setReadReceipt` go through the real bridge (a Unix socket, Main's
// controller and relay) to a window, which answers from the Local Host's real task service on a real
// task index. A change needs the revision the caller read; a stale one is a conflict (CLI exit 2).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { mcpBridgeParamsSchemas, mcpBridgeResultSchemas, type McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { createOrvletTaskIndexSyncer } from "../packages/services/src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { createOrvletTaskServiceAdapter } from "../packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";
import { runReadStateCommand } from "../apps/orvlet-cli/packages/cli/src/read-state-command.ts";
import { RPC_BRIDGE_METHODS, createBridgeCaller, isBridgeMethod, validateParams } from "../apps/orvlet-cli/packages/cli/src/rpc-protocol.ts";

const WORKSPACE = "/example/project";

async function harness(t: TestContext, windows: Record<number, string[]>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-read-receipt-bridge-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = new TaskIndexRepo(join(base, "tasks-index.sqlite"));
  t.after(() => repo.close());
  const agentService = {} as never;
  const host = createOrvletTaskServiceAdapter({ orvletAgentService: agentService, taskIndexRepo: repo, taskIndexSyncer: createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo }) });
  for (const taskId of new Set(Object.values(windows).flat())) {
    await repo.syncTaskMeta({ meta: { taskId, traceId: `trace-${taskId}`, title: taskId, workspacePath: WORKSPACE, createdAt: 1, updatedAt: 2, mode: "build", provider: "orvlet" } as never });
  }
  const asked: Array<{ windowId: number; request: McpBridgeWindowRequest }> = [];
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => Object.keys(windows).map(Number),
    send: (windowId, request) => {
      asked.push({ windowId, request });
      setImmediate(async () => {
        // The window's answer: the task must be one of its own; the receipt is the Host's.
        const params = request.params as { taskId: string; read?: boolean; revision?: string };
        if (!windows[windowId]!.includes(params.taskId)) {
          relay.resolve(windowId, { requestId: request.requestId, ok: false, error: { code: "not_found", message: "No open Orvlet window has this task." } } as never);
          return;
        }
        const target = { taskId: params.taskId, workspacePath: WORKSPACE };
        if (request.method === "tasks.readReceipt") {
          relay.resolve(windowId, { requestId: request.requestId, ok: true, result: { receipt: await host.getTaskReadReceipt(target) } } as never);
        } else {
          const result = await host.setTaskReadReceipt({ ...target, read: params.read!, revision: params.revision! });
          relay.resolve(windowId, { requestId: request.requestId, ok: true, result: { status: result.status, receipt: result.receipt } } as never);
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
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  const cli = async (...argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    stdout.on("data", (chunk) => out.push(String(chunk)));
    stderr.on("data", (chunk) => err.push(String(chunk)));
    const code = await runReadStateCommand({ argv: [...argv, "--bridge-file", paths.bridgeFile], stdout, stderr, env: {}, version: "test" });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { host, asked, cli, bridgeFile: paths.bridgeFile };
}

test("the bridge and the JSON-RPC surface offer the two receipt methods with strict, validated params and results", () => {
  assert.ok(isBridgeMethod("tasks.readReceipt") && isBridgeMethod("tasks.setReadReceipt"));
  assert.ok((RPC_BRIDGE_METHODS as readonly string[]).includes("tasks.setReadReceipt"));
  assert.equal(mcpBridgeParamsSchemas["tasks.setReadReceipt"].safeParse({ taskId: "t", read: true }).success, false, "a change must name a revision");
  assert.equal(mcpBridgeParamsSchemas["tasks.setReadReceipt"].safeParse({ taskId: "t", read: true, revision: "anything" }).success, false);
  assert.ok(mcpBridgeParamsSchemas["tasks.setReadReceipt"].safeParse({ taskId: "t", read: true, revision: "rv1.0" }).success);
  assert.equal(mcpBridgeResultSchemas["tasks.setReadReceipt"].safeParse({ status: "maybe", receipt: { taskId: "t", state: "read", revision: "rv1.0" } }).success, false);
  assert.throws(() => validateParams("tasks.setReadReceipt", { taskId: "t", read: true }));
});

test("orvlet read-state reads the receipt and changes it only with the revision it read (exit 2 on a stale one)", async (t) => {
  const h = await harness(t, { 1: ["other"], 2: ["t1"] });
  const first = await h.host.noteTaskVisibleResult({ taskId: "t1", workspacePath: WORKSPACE });

  const read = await h.cli("t1", "--json");
  assert.equal(read.code, 0, read.err);
  const receipt = JSON.parse(read.out);
  assert.deepEqual(receipt, first, "the CLI prints the Host's receipt");
  assert.deepEqual(h.asked.map((entry) => entry.windowId), [1, 2], "window 1 does not have the task; window 2 answers");

  const marked = await h.cli("t1", "--set", "read", "--revision", receipt.revision, "--json");
  assert.equal(marked.code, 0, marked.err);
  const markedBody = JSON.parse(marked.out);
  assert.equal(markedBody.status, "ok");
  assert.equal(markedBody.receipt.state, "read");
  assert.notEqual(markedBody.receipt.revision, receipt.revision);

  const stale = await h.cli("t1", "--set", "unread", "--revision", receipt.revision, "--json");
  assert.equal(stale.code, 2, "a stale revision exits with 2");
  assert.match(stale.err, /Nothing was changed/u);
  assert.deepEqual(JSON.parse(stale.out), { status: "conflict", receipt: markedBody.receipt });
  assert.deepEqual(await h.host.getTaskReadReceipt({ taskId: "t1", workspacePath: WORKSPACE }), markedBody.receipt, "the stale call changed nothing");

  const text = await h.cli("t1");
  assert.match(text.out, /^t1: read\nrevision: rv1\./u);
});

test("orvlet read-state refuses a change without the revision and tells a missing task", async (t) => {
  const h = await harness(t, { 1: ["t1"] });
  const missing = await h.cli("t1", "--set", "read");
  assert.equal(missing.code, 1);
  assert.match(missing.err, /needs --revision/u);
  const odd = await h.cli("t1", "--revision", "rv1.0");
  assert.equal(odd.code, 1);
  const unknownTask = await h.cli("no-such-task");
  assert.equal(unknownTask.code, 1);
  assert.match(unknownTask.err, /No open Orvlet window has this task/u);
  assert.equal(h.asked.filter((entry) => entry.request.method === "tasks.setReadReceipt").length, 0, "nothing was sent for a change without a revision");
});

test("a JSON-RPC client (orvlet rpc) reads and changes the receipt through the same bridge methods", async (t) => {
  const h = await harness(t, { 1: ["t1"] });
  const first = await h.host.noteTaskVisibleResult({ taskId: "t1", workspacePath: WORKSPACE });
  const call = createBridgeCaller(h.bridgeFile, "test");
  const got = (await call("tasks.readReceipt", validateParams("tasks.readReceipt", { taskId: "t1" }))) as { receipt: typeof first };
  assert.deepEqual(got.receipt, first);
  const ok = (await call("tasks.setReadReceipt", validateParams("tasks.setReadReceipt", { taskId: "t1", read: true, revision: first.revision }))) as { status: string; receipt: typeof first };
  assert.equal(ok.status, "ok");
  const conflict = (await call("tasks.setReadReceipt", validateParams("tasks.setReadReceipt", { taskId: "t1", read: true, revision: first.revision }))) as { status: string; receipt: typeof first };
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.receipt, ok.receipt);
});
