// Run with node --import tsx scripts/verify-wait-tool.mjs after building contracts/core.
// The built core entrypoint uses workspace shared packages that export TypeScript source.
// This qualifies real timers and the executor without invoking a model provider.
import assert from "node:assert/strict";
import {
  AgentRuntime,
  createToolRegistry,
  registerBuiltInTools,
} from "../apps/orvlet-cli/packages/core/dist/index.js";

import { InMemorySessionEventStore } from "../apps/orvlet-cli/packages/contracts/dist/index.js";

const registry = createToolRegistry();
registerBuiltInTools(registry, { silentDuplicateWarnings: true });
assert.ok(registry.toContracts().some((tool) => tool.name === "Wait"));
const events = [];
const runtime = new AgentRuntime(
  "wait-runtime-qualification",
  { mcp: { enabled: false }, workingDirectory: "/tmp", mode: "build", toolAllowlist: ["Wait"] },
  {
    eventStore: new InMemorySessionEventStore(),
    eventSink: { onSessionEvent: (event) => { events.push(event); } },
    modelFactory: () => { throw new Error("Wait qualification does not invoke a model"); },
    permissionBroker: {
      requestPermission: async () => { throw new Error("Wait unexpectedly asked for approval"); },
    },
  },
);
const execute = async (call, options = {}) => {
  const calls = [call];
  const { results } = await runtime.executeTools(calls, await runtime.scheduleTools(calls), {
    ...options, offeredToolNames: new Set(["Wait"]),
  });
  assert.equal(results.length, 1);
  return results[0];
};
try {
const begin = performance.now();
const completed = await execute({
  id: "wait-complete",
  name: "Wait",
  input: { duration_ms: 100 },
});
assert.equal(completed.success, true, completed.error?.message);
assert.ok(performance.now() - begin >= 100);
const cancelledAt = performance.now();
const controller = new AbortController();
const pending = execute(
  { id: "wait-cancel", name: "Wait", input: { duration_ms: 60_000 } },
  { signal: controller.signal },
);
setTimeout(() => controller.abort(), 30);
const cancelled = await pending;
assert.equal(cancelled.success, false);
assert.equal(cancelled.error?.type, "tool_cancelled");
assert.ok(performance.now() - cancelledAt < 2000);
assert.ok(events.some((event) => event.type === "tool_call_progress" && event.traceId));
console.log(
  JSON.stringify(
    {
      node: process.version,
      source: "built public AgentRuntime and its policy-bound executor",
      realTimer: true,
      completed: completed.success,
      cancelled: cancelled.error.type,
      cancellationMs: Math.round(performance.now() - cancelledAt),
      progressEvents: events.filter((event) => event.type === "tool_call_progress").length,
      modelProviderUsed: false,
    },
    null,
    2,
  ),
);

} finally { runtime.beginShutdown(); }
