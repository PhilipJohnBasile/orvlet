// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/coordinated-usage-settlement.row1526.test.ts
// Row 1526 remainder (wave-3 harvested): in one coordinated two-child run, per-child token
// usage is recorded per child and rolled into the parent run total exactly once; cancelling
// the parent settles every child (no orphans); one child's provider failure is reported on
// that child without claiming the other child's work failed. Exercised on the real
// WorkflowEngine with two actors standing for the two loopback-provider children of
// tests/coordinated-subagents.row1526.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryJournalStore } from "../src/engine/journal-memory.ts";
import { WorkflowEngine } from "../src/engine/engine.ts";
import { WorkflowError, type InstanceRef, type RunEvent, type WorkflowDriver } from "../src/engine/types.ts";

const flush = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function harness(runId: string) {
  const journal = new InMemoryJournalStore();
  const events: RunEvent[] = [];
  const started: InstanceRef[] = [];
  const cancelled: InstanceRef[] = [];
  const driver: WorkflowDriver = {
    journal,
    async createActorSession(actor) {
      return { id: `ses_${actor.siteId}_${actor.ordinal}` };
    },
    startAsk(_session, instance) {
      started.push(instance);
    },
    respondToSubmit() {},
    cancelAsk(instance) {
      cancelled.push(instance);
    },
    async executeWorldRead() {
      return null;
    },
    emit(event: RunEvent) {
      events.push(event);
    },
  };
  const engine = new WorkflowEngine({
    runId,
    driver,
    caps: { maxConcurrency: 2 },
    askSpecs: new Map([
      ["alpha-ask", { typed: false }],
      ["beta-ask", { typed: false }],
    ]),
    validate: () => [],
    scriptHash: `h-${runId}`,
  });
  const alpha = engine.createActor("alpha", "Alpha");
  const beta = engine.createActor("beta", "Beta");
  return { engine, events, started, cancelled, alpha, beta };
}

const usageOf = (events: RunEvent[]) =>
  events
    .filter((event) => event.type === "usage-updated")
    .map((event) => ({
      spentTokens: (event as { spentTokens: number }).spentTokens,
      tokens: (event as { tokens?: number }).tokens,
      instance: (event as { instance?: InstanceRef }).instance,
    }));

test("per-child usage rolls into the parent total once, named per child", async () => {
  const { engine, events, started, alpha, beta } = harness("run_1526_usage");
  const alphaAnswer = engine.ask("alpha-ask", alpha, "ALPHA-TASK");
  const betaAnswer = engine.ask("beta-ask", beta, "BETA-TASK");
  await flush();
  assert.equal(started.length, 2);
  const [alphaInstance, betaInstance] = started as [InstanceRef, InstanceRef];
  assert.notDeepEqual(alphaInstance, betaInstance, "each child keeps its own identity");

  engine.askStats(alphaInstance, { tokens: 100, toolCalls: 1, turns: 1 });
  engine.askStats(betaInstance, { tokens: 250, toolCalls: 0, turns: 1 });
  engine.askStats(alphaInstance, { tokens: 50, toolCalls: 0, turns: 1 });
  engine.askTurnEnded(alphaInstance, "ALPHA-OK");
  engine.askTurnEnded(betaInstance, "BETA-OK");
  await flush();
  assert.equal(await alphaAnswer, "ALPHA-OK");
  assert.equal(await betaAnswer, "BETA-OK");

  const usage = usageOf(events);
  // The parent total (spentTokens) is the running sum across both children…
  assert.deepEqual(usage.map((entry) => entry.spentTokens), [100, 350, 400]);
  // …and each round is attributed to exactly the child that spent it.
  assert.deepEqual(
    usage.map((entry) => [entry.instance === alphaInstance ? "alpha" : entry.instance === betaInstance ? "beta" : "?", entry.tokens]),
    [["alpha", 100], ["beta", 250], ["alpha", 50]],
  );
  const perChild = new Map<string, number>();
  for (const entry of usage) {
    const key = entry.instance === alphaInstance ? "alpha" : "beta";
    perChild.set(key, (perChild.get(key) ?? 0) + (entry.tokens ?? 0));
  }
  assert.deepEqual([...perChild.entries()].sort(), [["alpha", 150], ["beta", 250]], "per-child totals recorded once each");
  assert.equal([...perChild.values()].reduce((sum, value) => sum + value, 0), 400, "children sum to the parent total: never dropped or double-counted");
});

test("cancelling the parent settles every child: both asks cancelled, none left running", async () => {
  const { engine, events, started, cancelled, alpha, beta } = harness("run_1526_cancel");
  const outcomes: Array<Promise<unknown>> = [
    engine.ask("alpha-ask", alpha, "ALPHA-TASK").then(() => "resolved", (error: unknown) => (error as WorkflowError).code ?? String(error)),
    engine.ask("beta-ask", beta, "BETA-TASK").then(() => "resolved", (error: unknown) => (error as WorkflowError).code ?? String(error)),
  ];
  await flush();
  assert.equal(started.length, 2);

  engine.stop("user");
  await flush();
  const settled = await Promise.all(outcomes);
  assert.deepEqual([...cancelled].sort((a, b) => String(a).localeCompare(String(b))), [...started].sort((a, b) => String(a).localeCompare(String(b))), "every in-flight child received cancelAsk");
  assert.ok(settled.every((outcome) => outcome !== "resolved"), `both child asks settled as failures, got ${JSON.stringify(settled)}`);
  const nodeSettled = events.filter((event) => event.type === "node-settled");
  assert.equal(nodeSettled.length, 2, `both child nodes settled: ${JSON.stringify(nodeSettled.map((event) => (event as { outcome?: string }).outcome))}`);
  assert.ok(nodeSettled.every((event) => (event as { outcome?: string }).outcome === "cancelled"), "both children settled cancelled, no orphans");
  assert.ok(events.some((event) => event.type === "run-settled"), "the run itself settled");
  assert.equal(engine.status(), "stopped");
});

test("one child's provider failure fails only that child; the sibling's work still completes", async () => {
  const { engine, events, started, alpha, beta } = harness("run_1526_child_failure");
  const alphaOutcome = engine.ask("alpha-ask", alpha, "ALPHA-TASK").then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: (error as WorkflowError).code, message: (error as Error).message }),
  );
  const betaOutcome = engine.ask("beta-ask", beta, "BETA-TASK").then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: (error as WorkflowError).code, message: (error as Error).message }),
  );
  await flush();
  assert.equal(started.length, 2);
  const [alphaInstance, betaInstance] = started as [InstanceRef, InstanceRef];

  engine.askStats(alphaInstance, { tokens: 40, toolCalls: 0, turns: 1 });
  engine.askFailed(alphaInstance, new WorkflowError("DriverError", "provider fixture-a refused the request (HTTP 503)"));
  engine.askStats(betaInstance, { tokens: 70, toolCalls: 1, turns: 1 });
  engine.askTurnEnded(betaInstance, "BETA-OK");
  await flush();

  const alphaResult = await alphaOutcome;
  const betaResult = await betaOutcome;
  assert.deepEqual(betaResult, { ok: true, value: "BETA-OK" }, "the sibling child's work is not claimed failed");
  assert.equal(alphaResult.ok, false);
  assert.match(alphaResult.ok ? "" : alphaResult.message, /provider fixture-a refused/u, "the failure is reported on the failing child");

  const settledByInstance = new Map<InstanceRef, string>();
  for (const event of events) {
    if (event.type !== "node-settled") continue;
    const instance = (event as { instance?: InstanceRef }).instance;
    if (instance) settledByInstance.set(instance, (event as { outcome?: string }).outcome ?? "?");
  }
  // Usage spent before the failure is still attributed, and the run total keeps both children.
  const usage = usageOf(events);
  assert.deepEqual(usage.map((entry) => entry.spentTokens), [40, 110]);
  assert.notEqual(engine.status(), "errored", "a catchable child failure does not error the whole run by itself");
});
