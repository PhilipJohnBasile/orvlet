// Run with pnpm exec tsx --test tests/app-control-retry.row3462.test.ts after building the CLI contracts.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { createProtocolAppControlPort } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/app-control-port.js";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.js";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.js";
import { createAppControlToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/app-control.js";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.js";
import {
  createAppControlHost,
  type AppControlHostRequest,
  type AppControlTaskService,
} from "../packages/services/src/session/appControlHost.js";
import {
  orvletAppControlRequestParamsSchema,
  orvletAppControlResponseSchema,
  type OrvletAppControlRequestParams,
} from "../packages/shared/src/app-control.js";

const workspace = { workspacePath: tmpdir(), workspaceKey: tmpdir() };
const sessionId = "sess_sender";
const start = { kind: "start_task", prompt: "Inspect the parser", open: false } as const;
const message = { kind: "message_task", taskId: "target", message: "Check this", messageId: "m1" } as const;

function fixture() {
  const effects: string[] = [];
  let now = 0;
  const meta = (taskId: string) => ({ taskId, workspacePath: workspace.workspacePath, title: "Fixture", updatedAt: 1 });
  const tasks = {
    listTasks: async () => [meta(sessionId), meta("target")],
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
    async createTask() { effects.push("created"); return meta("child"); },
    async sendPrompt() { effects.push("prompt"); },
    async deliverCrossSessionMessage({ messageId }: { messageId: string }) { effects.push(messageId); return "held"; },
    async setCrossSessionMessagePolicy() { assert.fail(); },
    async listPendingCrossSessionMessages() { assert.fail(); },
    async resolvePendingCrossSessionMessage() { assert.fail(); },
    async waitForCrossSessionTaskIdle() { assert.fail(); },
  } as unknown as AppControlTaskService;
  const host = createAppControlHost({
    tasks: () => tasks, emit: () => assert.fail(), idempotencyMaxEntries: 2,
    now: () => now, idempotencyTtlMs: 100,
  });
  return { host, effects, expire: () => { now += 101; } };
}

for (const kind of ["start_task", "message_task"] as const) {
  test(`app_${kind} returns the original receipt through the executor after a lost response`, async (t) => {
    const { host, effects } = fixture();
    t.after(() => host.dispose());
    const name = `app_${kind}`;
    const input = kind === "start_task" ? { prompt: start.prompt } : { task_id: message.taskId, message: message.message };
    const registry = createToolRegistry();
    const entry = createAppControlToolEntries().find((tool) => tool.metadata.name === name);
    assert.ok(entry);
    registry.register({ ...entry, timeout: { kind: "timed", defaultMs: 100, maxMs: 100, allowCallOverride: false } });
    const requests: OrvletAppControlRequestParams[] = [];
    const receipts: unknown[] = [];
    const cancel = new AbortController();
    const port = createProtocolAppControlPort({
      notify: () => assert.fail(),
      async requestClient(method, raw, schema, options) {
        assert.equal(method, "interaction/appControl");
        const request = orvletAppControlRequestParamsSchema.parse(raw);
        requests.push(request);
        const result = orvletAppControlResponseSchema.parse(await host.handle(request));
        assert.ok(result.ok, result.message);
        receipts.push(result);
        if (requests.length === 1) {
          // Drop only the response. The Host has already admitted the operation.
          await new Promise<void>((_, reject) => {
            options?.signal?.throwIfAborted();
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
          });
        }
        if (requests.length === 3) cancel.abort();
        if (requests.length === 4) throw new Error("Lost response");
        return schema.parse(result);
      },
    }, workspace);
    const approvals: unknown[] = [];
    const executor = new ToolExecutorImpl({
      registry,
      emitEvent: async () => {},
      permissionService: new PermissionService(),
      permissionBroker: {
        requestPermission: async (request) => {
          approvals.push(request.input);
          return { decision: approvals.length === 2 ? "deny" : "allow" };
        },
      },
      sessionStore: {
        getSession: async () => ({ projectID: "project" }),
        getProjectPermission: async () => null,
        saveProjectPermission: async () => null,
      } as never,
      sessionId: sessionId as never,
      workingDirectory: workspace.workspacePath,
      workspaceRoot: workspace.workspacePath,
      mode: "yolo",
      appControlPort: port,
    });
    for (const bad of ["", " ", null, "x".repeat(257), "key\n", 1]) {
      const invalid = await executor.execute({ id: "invalid", name, input: { ...input, retryOf: bad } });
      assert.equal(invalid.success, false, JSON.stringify({ bad, invalid }));
    }
    assert.equal(approvals.length, 0);
    assert.equal(requests.length, 0);
    const first = await executor.execute({ id: "call_1", name, input });
    assert.equal(first.success, false);
    const diagnostic = String(first.modelContent ?? first.error?.message);
    assert.match(diagnostic, /timed out/u);
    const retryOf = diagnostic.match(/\[idempotency_key: ([^\]]+)\]/u)?.[1];
    assert.equal(retryOf, "call_1");
    assert.equal(receipts.length, 1);
    const retryInput = { ...input, retryOf };
    const denied = await executor.execute({ id: "call_2", name, input: retryInput });
    assert.equal(denied.success, false);
    assert.equal(requests.length, 1);
    const retry = await executor.execute({ id: "call_3", name, input: retryInput });
    assert.equal(retry.success, true, JSON.stringify(retry));
    assert.equal(approvals.length, 3);
    assert.deepEqual(approvals.slice(1).map((approval) => (approval as { retryOf: unknown }).retryOf), [retryOf, retryOf]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.requestId, retryOf);
    assert.equal(requests[0]?.retryOf, undefined);
    assert.equal(requests[1]?.requestId, retryOf);
    assert.equal(requests[1]?.retryOf, retryOf);
    assert.deepEqual(receipts[1], receipts[0]);
    assert.match(String(retry.modelContent), kind === "start_task" ? /child/u : /Message id: call_1/u);
    const cancelled = await executor.execute({ id: "call_4", name, input: retryInput }, { signal: cancel.signal });
    assert.equal(cancelled.success, false);
    assert.match(String(cancelled.error?.message), /cancelled.*\[idempotency_key: call_1\]/su);
    const lost = await executor.execute({ id: "call_5", name, input: retryInput });
    assert.match(String(lost.modelContent), /Lost response.*\[idempotency_key: call_1\]/su);
    assert.equal(approvals.length, 5);
    assert.equal(requests.length, 4);
    assert.deepEqual(effects, kind === "start_task" ? ["created", "prompt"] : ["call_1"]);
  });
}

test("retry refuses stale or mismatched calls without issuing any work", async (t) => {
  const { host, effects, expire } = fixture();
  t.after(() => host.dispose());
  const original = { workspace, sessionId, operation: start, requestId: "key" };
  const retry = { ...original, retryOf: original.requestId };
  const refused = async (request: AppControlHostRequest) => {
    const result = await host.handle(request);
    assert.ok(!result.ok && result.code === "refused", JSON.stringify(result));
  };
  await refused(retry);
  assert.ok((await host.handle(original)).ok);
  for (const mismatch of [
    { sessionId: "other" },
    { workspace: { ...workspace, workspaceIdentity: "remote", workspaceKey: "remote" } },
    { workspace: { ...workspace, remoteSessionId: "different" } },
    { operation: { ...start, open: true } },
    { operation: { ...start, prompt: "Change" } },
    { operation: { ...start, title: "Edited" } },
    { operation: { ...start, isolation: "worktree" as const } },
    { operation: message },
  ]) await refused({ ...retry, ...mismatch });
  for (const invalid of [
    { retryOf: "" }, { retryOf: "key\n" }, { retryOf: "x".repeat(257) },
    { requestId: "other" }, { operation: { kind: "list_tasks" as const } },
  ]) {
    assert.equal(orvletAppControlRequestParamsSchema.safeParse({ ...retry, ...invalid }).success, false);
    await refused({ ...retry, ...invalid });
  }
  const send = { workspace, sessionId, operation: message, requestId: "msg" };
  assert.ok((await host.handle(send)).ok);
  await refused({ ...send, retryOf: "msg", operation: { ...message, taskId: "other" } });
  await refused({ ...send, retryOf: "msg", operation: { ...message, message: "Edited" } });
  assert.ok((await host.handle({ ...send, requestId: "fresh", operation: { ...message, messageId: "m2" } })).ok);
  await refused(retry); // Evicted.
  expire();
  await refused({ ...send, retryOf: "msg" });
  assert.deepEqual(effects, ["created", "prompt", "m1", "m2"]);
});

test("pending requests stay coalesced at capacity and a failed admission cannot be reissued by retry", async (t) => {
  const { host, effects } = fixture();
  t.after(() => host.dispose());
  const first = { workspace, sessionId, operation: start, requestId: "one" };
  const second = { ...first, requestId: "two" };
  const third = { ...first, requestId: "three" };
  assert.equal((await host.handle({ ...first, signal: AbortSignal.abort() })).ok, false);
  assert.deepEqual(effects, []);
  const one = host.handle(first);
  const two = host.handle(second);
  const join = host.handle({ ...first, retryOf: first.requestId });
  const full = await host.handle(third);
  assert.ok(!full.ok && full.code === "refused");
  assert.deepEqual(await join, await one);
  assert.ok((await two).ok);
  assert.deepEqual(effects, ["created", "created", "prompt", "prompt"]);
  const failed = { ...third, operation: { ...message, taskId: "missing" } };
  const unavailable = await host.handle(failed);
  assert.ok(!unavailable.ok && unavailable.code === "not_found");
  const replay = await host.handle({ ...failed, retryOf: third.requestId });
  assert.ok(!replay.ok && replay.code === "refused");
  assert.equal(effects.length, 4);
});
