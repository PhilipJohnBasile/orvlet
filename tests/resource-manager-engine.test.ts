// Run with: pnpm exec tsx --test tests/resource-manager-engine.test.ts
// specs/orvlet-engine.md, "Resource Manager": the Orvlet Engine's process is a row among the basic
// services. Main names the engine's pid in one Host's sampling request; that Host adds the pid's
// sample from the process table it already reads; Main shows the larger of the resident size and the
// engine's reported footprint. A request without the pid adds nothing, and the message is validated.
import assert from "node:assert/strict";
import test from "node:test";
import { createHostResourceUsageResponder } from "../packages/desktop/src/host/hostResourceUsage.ts";
import { applyEngineFootprint, requestHostResourceUsage } from "../packages/desktop/src/main/resourceManagerHostSampling.ts";
import { hostResourceUsageSnapshotRequestMessageSchema, type HostResourceUsageSnapshotResultResponse } from "../packages/shared/src/index.ts";

const MB = 1024 * 1024;

function responder() {
  const posted: HostResourceUsageSnapshotResultResponse[] = [];
  const samples = new Map([
    [100, { pid: 100, ppid: 1, rssKb: 50 * 1024, cpuPercent: 1, command: "/Applications/Orvlet.app/Contents/Frameworks/Host" }],
    [200, { pid: 200, ppid: 1, rssKb: 900 * 1024, cpuPercent: 37.5, command: "/x/resources/orvlet-engine/orvlet-engine" }],
  ]);
  const host = createHostResourceUsageResponder({
    getAgentService: () => undefined,
    postMessage: (message) => posted.push(message),
    hostPid: 100,
    sampler: { sample: async () => samples },
    now: () => 1,
  });
  return { host, posted };
}

test("a Host adds the engine's sample when Main names its pid, and nothing otherwise", async () => {
  const { host, posted } = responder();
  await host.handleRequest({ type: "resource-usage-snapshot-request", requestId: "r1", enginePid: 200 });
  assert.deepEqual(posted[0]?.processes, [
    { pid: 200, name: "Orvlet Engine", category: "base", groupKey: "engine", groupLabel: "engine", cpuPercent: 37.5, memoryBytes: 900 * MB },
  ]);
  await host.handleRequest({ type: "resource-usage-snapshot-request", requestId: "r2" });
  assert.deepEqual(posted[1]?.processes, []);
  // A pid that is not in the table (the engine just stopped) adds nothing.
  await host.handleRequest({ type: "resource-usage-snapshot-request", requestId: "r3", enginePid: 999 });
  assert.deepEqual(posted[2]?.processes, []);
});

test("Main sends the pid to the Host it asks, and shows the larger of resident size and footprint", async () => {
  const sent: unknown[] = [];
  const child = { postMessage: (message: unknown) => sent.push(message) };
  const pending = requestHostResourceUsage("local-1", child, 50, undefined, 200);
  await pending;
  assert.equal((sent[0] as { enginePid?: number }).enginePid, 200);
  assert.ok(hostResourceUsageSnapshotRequestMessageSchema.safeParse(sent[0]).success);
  assert.equal(hostResourceUsageSnapshotRequestMessageSchema.safeParse({ ...(sent[0] as object), enginePid: -1 }).success, false);

  const row = { pid: 200, name: "Orvlet Engine", category: "base" as const, groupKey: "engine", groupLabel: "engine", cpuPercent: 3, memoryBytes: 900 * MB };
  const other = { ...row, pid: 300, name: "node" };
  assert.deepEqual(
    applyEngineFootprint([row, other], { pid: 200, footprintBytes: 5_000 * MB }).map((entry) => entry.memoryBytes),
    [5_000 * MB, 900 * MB],
  );
  assert.equal(applyEngineFootprint([row], { pid: 200, footprintBytes: 10 * MB })[0]?.memoryBytes, 900 * MB);
  assert.equal(applyEngineFootprint([row], undefined)[0]?.memoryBytes, 900 * MB);
});
