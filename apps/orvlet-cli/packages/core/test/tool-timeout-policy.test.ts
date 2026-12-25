// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/tool-timeout-policy.test.ts
// Every tool call has a deadline (the tool's own `timeoutMs`, else the executor default); a call
// that passes it is stopped with a clear, recoverable error the model receives, and the handler's
// abort signal fires so it can clean up. Evidence for the ledger row "Tool timeout policy".
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEvent, SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { resolveTimeoutMs } from "../src/tool/executor/timeout.ts";
import { modelContentForToolResult } from "../src/runtime/helpers/tool-result.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry } from "../src/tool/types.ts";

function slowTool(name: string, metadata: Record<string, unknown>, aborted: string[]): ToolEntry {
  return {
    capability: `Slow ${name}`,
    metadata: {
      ...metadata,
      name,
      description: "Waits until aborted.",
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    handler: async (_input: unknown, context: { abortSignal?: AbortSignal }) =>
      new Promise((resolve) => {
        context.abortSignal?.addEventListener("abort", () => {
          aborted.push(name);
          resolve({ ok: false });
        });
      }),
  } as unknown as ToolEntry;
}

test("a tool that passes its deadline fails with a clear error and is aborted", async () => {
  const aborted: string[] = [];
  const events: SessionEvent[] = [];
  const registry = createToolRegistry();
  registry.register(slowTool("SlowOwn", { timeoutMs: 40 }, aborted));
  registry.register(slowTool("SlowDefault", {}, aborted));
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "ok" }) },
    emitEvent: async (event) => {
      events.push(event);
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    sessionId: "session" as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode: "yolo",
    defaultTimeoutMs: 60,
  });

  const started = Date.now();
  const own = await executor.execute({ id: "call_1", name: "SlowOwn", input: {} }, {});
  assert.equal(own.success, false);
  assert.match(String(own.error?.message), /Tool execution timed out after 40ms/u);
  assert.match(JSON.stringify(modelContentForToolResult(own)), /timed out after 40ms/u);
  assert.ok(Date.now() - started < 5_000);

  const fallback = await executor.execute({ id: "call_2", name: "SlowDefault", input: {} }, {});
  assert.equal(fallback.success, false);
  assert.match(String(fallback.error?.message), /timed out after 60ms/u);
  assert.deepEqual(aborted.sort(), ["SlowDefault", "SlowOwn"]);
});

test("per-tool policies: none, caps and call overrides", () => {
  const entry = (timeout: unknown, metadataTimeout?: number) =>
    ({ metadata: { name: "T", timeoutMs: metadataTimeout }, timeout }) as unknown as ToolEntry;
  assert.equal(resolveTimeoutMs(entry({ kind: "none" }), {}, 1000), undefined);
  assert.equal(resolveTimeoutMs(entry(undefined, 250), {}, 1000), 250);
  assert.equal(resolveTimeoutMs(entry(undefined), {}, 1000), 1000);
  assert.equal(
    resolveTimeoutMs(entry({ allowCallOverride: true, maxMs: 5000, defaultMs: 100 }), { timeout_ms: 90_000 }, 1000),
    5000,
  );
  assert.equal(
    resolveTimeoutMs(entry({ allowCallOverride: true, defaultMs: 100, cleanupGraceMs: 20 }), { timeout: 300 }, 1000),
    320,
  );
});
