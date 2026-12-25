// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/usage-attribution.row1581.test.ts
// specs/background-tasks.md: the engine names the ask that spent tokens in `usage-updated`, so the
// Background tasks pane can show tokens per agent. The run total is unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryJournalStore } from "../src/engine/journal-memory.ts";
import { WorkflowEngine } from "../src/engine/engine.ts";
import type { InstanceRef, RunEvent, WorkflowDriver } from "../src/engine/types.ts";

const flush = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("usage-updated carries the ask and the tokens of that round", async () => {
  const journal = new InMemoryJournalStore();
  const events: RunEvent[] = [];
  const started: InstanceRef[] = [];
  const driver: WorkflowDriver = {
    journal,
    async createActorSession(actor) {
      return { id: `ses_${actor.siteId}_${actor.ordinal}` };
    },
    startAsk(_session, instance) {
      started.push(instance);
    },
    respondToSubmit() {},
    cancelAsk() {},
    async executeWorldRead() {
      return null;
    },
    emit(event: RunEvent) {
      events.push(event);
    },
  };
  const engine = new WorkflowEngine({
    runId: "run_usage_attribution",
    driver,
    caps: { maxConcurrency: 2 },
    askSpecs: new Map([["review", { typed: false }]]),
    validate: () => [],
    scriptHash: "h-usage",
  });
  const actor = engine.createActor("reviewer", "Reviewer");
  const answer = engine.ask("review", actor, "look at it");
  await flush();
  assert.equal(started.length, 1);
  const instance = started[0]!;
  engine.askStats(instance, { tokens: 120, toolCalls: 1, turns: 1 });
  engine.askStats(instance, { tokens: 80, toolCalls: 0, turns: 1 });
  engine.askTurnEnded(instance, "ok");
  await flush();
  await answer;

  const usage = events.filter((event) => event.type === "usage-updated");
  assert.deepEqual(
    usage.map((event) => ({
      spentTokens: (event as { spentTokens: number }).spentTokens,
      tokens: (event as { tokens?: number }).tokens,
      instance: (event as { instance?: InstanceRef }).instance,
    })),
    [
      { spentTokens: 120, tokens: 120, instance },
      { spentTokens: 200, tokens: 80, instance },
    ],
  );
});
