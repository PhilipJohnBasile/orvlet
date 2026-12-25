// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/subagent-limits.row2070.test.ts
// specs/subagent-limits.md: the Agent tool's subagent port refuses launches when subagents are off or
// the chat is at its cap, and reads the policy again only when a new turn first launches.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOutput, SubagentLaunchRequest, SubagentPort } from "@orvlet/contracts";
import type { ResolvedSubagentPolicy } from "@orvlet/shared/subagent-limits";
import { withSubagentLimits } from "../src/subagent/limits.ts";

function policy(partial: Partial<ResolvedSubagentPolicy>): ResolvedSubagentPolicy {
  return { allowed: true, source: { allowed: "default", maxConcurrent: "default" }, ...partial };
}

function fakePort() {
  const launched: string[] = [];
  const holds = new Map<string, () => void>();
  const finishBackground = new Map<string, () => void>();
  const port = {
    async launch(request: SubagentLaunchRequest) {
      launched.push(request.description);
      if (request.runInBackground) {
        return { status: "async_launched", agentId: request.description, description: request.description, prompt: "", outputFile: "x" } as unknown as AgentOutput;
      }
      await new Promise<void>((resolve) => holds.set(request.description, resolve));
      return { status: "completed", agentId: request.description } as unknown as AgentOutput;
    },
    async run() {
      throw new Error("not used");
    },
    waitForTask(taskId: string) {
      return new Promise((resolve) => finishBackground.set(taskId, () => resolve(undefined)));
    },
  } as unknown as SubagentPort;
  return { port, launched, holds, finishBackground };
}

const request = (description: string, turnId = "turn-1", runInBackground = false) =>
  ({ description, turnId, runInBackground, sessionId: "s", prompt: "p" }) as unknown as SubagentLaunchRequest;

test("a launch is refused when subagents are turned off, with the reason in the error", async () => {
  const fake = fakePort();
  const port = withSubagentLimits(fake.port, { read: async () => policy({ allowed: false }) });
  await assert.rejects(port.launch(request("a")), /turned off/u);
  assert.deepEqual(fake.launched, []);
});

test("foreground launches count until they return; the cap frees a slot afterwards", async () => {
  const fake = fakePort();
  const port = withSubagentLimits(fake.port, { read: async () => policy({ maxConcurrent: 2 }) });
  const first = port.launch(request("a"));
  const second = port.launch(request("b"));
  await new Promise((resolve) => setImmediate(resolve));
  const queued: Array<{ running: number; max: number; position: number }> = [];
  const third = port.launch(request("c"), { onQueued: (info) => void queued.push(info) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["a", "b"], "the third waits for a slot instead of failing");
  assert.deepEqual(queued, [{ running: 2, max: 2, position: 1 }], "and says it is waiting");
  fake.holds.get("a")!();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["a", "b", "c"], "a finished launch hands its slot to the waiting one");
  fake.holds.get("b")!();
  fake.holds.get("c")!();
  await Promise.all([second, third]);
});

test("a background launch counts until its task ends", async () => {
  const fake = fakePort();
  const port = withSubagentLimits(fake.port, { read: async () => policy({ maxConcurrent: 1 }) });
  await port.launch(request("bg", "turn-1", true));
  const next = port.launch(request("next", "turn-1", true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["bg"], "the next background launch waits");
  fake.finishBackground.get("bg")!();
  await next;
  assert.deepEqual(fake.launched, ["bg", "next"]);
});

test("the policy is read when a new turn first launches, not during a turn", async () => {
  const fake = fakePort();
  let current = policy({ allowed: true });
  let reads = 0;
  const port = withSubagentLimits(fake.port, {
    read: async () => {
      reads += 1;
      return current;
    },
  });
  await port.launch(request("a", "turn-1", true));
  current = policy({ allowed: false });
  await port.launch(request("b", "turn-1", true));
  assert.equal(reads, 1, "the turn keeps the policy it started with");
  await assert.rejects(port.launch(request("c", "turn-2", true)), /turned off/u);
  assert.equal(reads, 2);
});

test("an unreadable policy keeps the previous one and never blocks", async () => {
  const fake = fakePort();
  const warnings: string[] = [];
  const port = withSubagentLimits(fake.port, {
    read: async () => {
      throw new Error("disk");
    },
    logger: { warn: (message) => void warnings.push(message) },
  });
  await port.launch(request("a", "turn-1", true));
  assert.deepEqual(fake.launched, ["a"]);
  assert.equal(warnings.length, 1);
});

test("the environment cap and the Settings cap combine to the smaller; waiting launches start in order", async () => {
  const fake = fakePort();
  const port = withSubagentLimits(fake.port, { read: async () => policy({ maxConcurrent: 4 }), envCap: 1 });
  const first = port.launch(request("a"));
  const second = port.launch(request("b"));
  const third = port.launch(request("c"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["a"], "one at a time under ORVLET_MAX_SUBAGENTS=1");
  fake.holds.get("a")!();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["a", "b"], "b before c");
  fake.holds.get("b")!();
  await second;
  await new Promise((resolve) => setImmediate(resolve));
  fake.holds.get("c")!();
  await third;
  assert.deepEqual(fake.launched, ["a", "b", "c"]);
});

test("a waiting launch that is cancelled leaves the queue without taking a slot", async () => {
  const fake = fakePort();
  const port = withSubagentLimits(fake.port, { read: async () => policy({ maxConcurrent: 1 }) });
  const first = port.launch(request("a"));
  await new Promise((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const waiting = port.launch(request("b"), { signal: controller.signal });
  const waitingResult = assert.rejects(waiting, /cancelled|abort/iu);
  controller.abort();
  await waitingResult;
  fake.holds.get("a")!();
  await first;
  const after = port.launch(request("c"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.launched, ["a", "c"]);
  fake.holds.get("c")!();
  await after;
});
