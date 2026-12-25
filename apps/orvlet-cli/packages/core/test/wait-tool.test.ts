import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import {
  CoreErrorType,
  WaitInputSchema,
  WaitOutputSchema,
  type PermissionRuleset,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { waitWithTimer } from "../src/tool/adapters/wait-timer.ts";
import { waitToolEntry } from "../src/tool/handlers/wait.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { PermissionService } from "../src/permission/service.ts";

function executor(rules: PermissionRuleset | null = null) {
  const registry = createToolRegistry();
  registry.register(waitToolEntry);
  const events: SessionEvent[] = [];
  let approvals = 0;
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async () => {
        approvals++;
        return { decision: "deny", reason: "Unexpected approval" };
      },
    },
    emitEvent: async (event) => {
      events.push(event);
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    sessionId: "wait-test" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
    } as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  });
  return { instance, events, approvals: () => approvals };
}

test("Wait validates strict finite integer duration and bounded successful output", () => {
  for (const duration_ms of [0, -1, 1.5, Infinity, NaN, 60_001, "10", null]) {
    assert.equal(WaitInputSchema.safeParse({ duration_ms }).success, false);
  }
  assert.equal(WaitInputSchema.safeParse({ duration_ms: 1, command: "ignored" }).success, false);
  for (const duration_ms of [1, 60_000])
    assert.equal(WaitInputSchema.parse({ duration_ms }).duration_ms, duration_ms);
  assert.equal(
    WaitOutputSchema.safeParse({ requested_ms: 1, elapsed_ms: 2, completed: true }).success,
    true,
  );
});

test("real timer completes and removes its abort listener", async () => {
  const signal = new AbortController().signal;
  const elapsed = await waitWithTimer(20, signal);
  assert.ok(elapsed >= 20 && elapsed < 5000, `elapsed ${elapsed}`);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("pre-cancelled and mid-wait cancellation release the timer and listener promptly", async () => {
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(waitWithTimer(60_000, pre.signal), { type: CoreErrorType.ToolCancelled });
  assert.equal(getEventListeners(pre.signal, "abort").length, 0);
  const mid = new AbortController();
  const started = performance.now();
  const waiting = waitWithTimer(60_000, mid.signal);
  assert.equal(getEventListeners(mid.signal, "abort").length, 1);
  mid.abort();
  await assert.rejects(waiting, { type: CoreErrorType.ToolCancelled });
  assert.ok(performance.now() - started < 1000);
  assert.equal(getEventListeners(mid.signal, "abort").length, 0);
});

test("concurrent waits are independent", async () => {
  const a = new AbortController(),
    b = new AbortController();
  const first = waitWithTimer(60_000, a.signal);
  const second = waitWithTimer(5, b.signal);
  a.abort();
  await assert.rejects(first, { type: CoreErrorType.ToolCancelled });
  assert.ok((await second) >= 5);
  assert.equal(b.signal.aborted, false);
});

test("built-in registration exposes Wait once, preserves alias and prompt-profile boundary", () => {
  const registry = createToolRegistry();
  registerBuiltInTools(registry, { silentDuplicateWarnings: true });
  assert.equal(registry.get("Wait"), registry.get("Sleep"));
  const offered = registry.toContracts();
  assert.equal(offered.filter((entry) => entry.name === "Wait").length, 1);
  assert.equal(
    offered.some((entry) => entry.name === "Sleep"),
    false,
  );
  assert.ok(
    selectPromptProfileTools(offered, { profile: "compact", planEnabled: false }).some(
      (entry) => entry.name === "Wait",
    ),
  );
  assert.ok(
    !selectPromptProfileTools(offered, { profile: "minimal", planEnabled: false }).some(
      (entry) => entry.name === "Wait",
    ),
  );
});

test("normal executor runs the real timer, emits traced progress, and needs no approval", async () => {
  const f = executor();
  const result = await f.instance.execute({
    id: "wait-real",
    name: "Wait",
    input: { duration_ms: 15 },
  });
  assert.equal(result.success, true, result.error?.message);
  assert.equal(f.approvals(), 0);
  assert.match(JSON.stringify(result), /requested_ms/);
  assert.ok(f.events.some((event) => event.type === "tool_call_progress" && event.traceId));
});

test("explicit deny and offered-tool exclusion prevent execution", async () => {
  const denied = executor({ version: 1, deny: [{ toolName: "Wait" }] });
  const result = await denied.instance.execute({
    id: "wait-deny",
    name: "Wait",
    input: { duration_ms: 60_000 },
  });
  assert.equal(result.success, false);
  assert.equal(denied.approvals(), 0);
  const alias = await denied.instance.execute({
    id: "wait-alias-deny",
    name: "Sleep",
    input: { duration_ms: 60_000 },
  });
  assert.equal(alias.success, false, "An alias must not bypass the canonical deny rule");
  const hidden = executor();
  const blocked = await hidden.instance.execute(
    { id: "wait-hidden", name: "Wait", input: { duration_ms: 60_000 } },
    { offeredToolNames: new Set(["Read"]) },
  );
  assert.equal(blocked.success, false);
});

test("normal executor cancellation does not report a completed wait", async () => {
  const f = executor();
  const abort = new AbortController();
  const waiting = f.instance.execute(
    { id: "wait-stop", name: "Wait", input: { duration_ms: 60_000 } },
    { signal: abort.signal },
  );
  setTimeout(() => abort.abort(), 15);
  const result = await waiting;
  assert.equal(result.success, false);
  assert.equal(result.error?.type, CoreErrorType.ToolCancelled);
});
