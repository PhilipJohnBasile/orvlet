// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/replay-order.test.ts
// specs/dynamic-workflows.md "Resume replay order": a resumed run releases cached settlements in the
// first-life settle order, so a fan-out whose branches finished out of order replays without
// InputHashMismatch.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryJournalStore } from "../src/engine/journal-memory.ts";
import { WorkflowEngine } from "../src/engine/engine.ts";
import { ReplaySettleOrder } from "../src/engine/replay-order.ts";
import type { InstanceRef, WorkflowDriver } from "../src/engine/types.ts";

const RUN_ID = "run_replay_order";

type Started = { instance: InstanceRef; instructions: string };

function createDriver(journal: InMemoryJournalStore) {
  const started: Started[] = [];
  const driver: WorkflowDriver = {
    journal,
    async createActorSession(actor) {
      return { id: `ses_${actor.siteId}_${actor.ordinal}` };
    },
    startAsk(_session, instance, message) {
      started.push({ instance, instructions: message.instructions });
    },
    respondToSubmit() {},
    cancelAsk() {},
    async executeWorldRead() {
      return null;
    },
    emit() {},
  };
  return { driver, started };
}

function createEngine(journal: InMemoryJournalStore, driver: WorkflowDriver) {
  return new WorkflowEngine({
    runId: RUN_ID,
    driver,
    caps: { maxConcurrency: 4 },
    askSpecs: new Map([
      ["first", { typed: false }],
      ["follow", { typed: false }],
    ]),
    validate: () => [],
    scriptHash: "h1",
  });
}

const flush = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * The script: two subagents fan out; after its first answer each branch asks a follow-up at a
 * shared site, so the follow-up ordinals depend on which first answer arrived first.
 */
function runScript(engine: WorkflowEngine) {
  const a = engine.createActor("actorA", "Reviewer A");
  const b = engine.createActor("actorB", "Reviewer B");
  const followUps: Array<{ branch: string; result: unknown }> = [];
  const done = Promise.all(
    [
      ["A", a],
      ["B", b],
    ].map(async ([branch, actor]) => {
      await engine.ask("first", actor!, `first question for ${branch}`);
      const result = await engine.ask("follow", actor!, `follow-up for ${branch}`);
      followUps.push({ branch: branch!, result });
    }),
  );
  return { done, followUps };
}

test("a resumed fan-out replays in the first-life settle order", async () => {
  const journal = new InMemoryJournalStore();

  // First life: B's first answer arrives before A's, so B's follow-up gets follow@0.
  const life1 = createDriver(journal);
  const engine1 = createEngine(journal, life1.driver);
  const run1 = runScript(engine1);
  await flush();
  const firstA = life1.started.find((s) => s.instructions === "first question for A")!;
  const firstB = life1.started.find((s) => s.instructions === "first question for B")!;
  assert.ok(firstA.instance.ordinal < firstB.instance.ordinal, "A is admitted first");
  engine1.askTurnEnded(firstB.instance, "B answered first");
  await flush();
  engine1.askTurnEnded(firstA.instance, "A answered second");
  await flush();
  const follows = life1.started
    .filter((s) => s.instance.siteId === "follow")
    .sort((left, right) => left.instance.ordinal - right.instance.ordinal);
  assert.deepEqual(
    follows.map((s) => s.instructions),
    ["follow-up for B", "follow-up for A"],
    "first life: the follow-up ordinals follow completion order",
  );
  engine1.askTurnEnded(follows[0]!.instance, "done B");
  engine1.askTurnEnded(follows[1]!.instance, "done A");
  await flush();
  await run1.done;
  // The process "crashes" here: the run is never settled, so the journal stays resumable.

  // Second life: every ask is a cache hit. Without the gate, A's continuation would run first and
  // its follow-up would take follow@0, whose recorded input belongs to B: InputHashMismatch.
  const life2 = createDriver(journal);
  const engine2 = createEngine(journal, life2.driver);
  const run2 = runScript(engine2);
  await flush();
  await run2.done;
  assert.equal(life2.started.length, 0, "nothing runs live on replay");
  assert.deepEqual(
    run2.followUps.map((entry) => [entry.branch, entry.result]),
    [
      ["B", "done B"],
      ["A", "done A"],
    ],
  );
  assert.notEqual(engine2.status(), "failed");
});

test("the gate releases unknown instances at once and everything when opened", async () => {
  const order = new ReplaySettleOrder(["s@1", "s@0"]);
  const released: string[] = [];
  order.hold({ siteId: "other", ordinal: 0 }, () => released.push("other"));
  assert.deepEqual(released, ["other"], "an instance outside the order is not held");
  order.hold({ siteId: "s", ordinal: 0 }, () => released.push("s@0"));
  await Promise.resolve();
  assert.deepEqual(released, ["other"], "s@0 waits for s@1");
  order.hold({ siteId: "s", ordinal: 1 }, () => released.push("s@1"));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(released, ["other", "s@1", "s@0"]);

  const parked = new ReplaySettleOrder(["x@0", "x@1"]);
  const late: string[] = [];
  parked.hold({ siteId: "x", ordinal: 1 }, () => late.push("x@1"));
  parked.open();
  assert.deepEqual(late, ["x@1"], "settling the run releases parked entries");
});

test("a fresh run uses an empty gate", () => {
  const released: string[] = [];
  ReplaySettleOrder.empty().hold({ siteId: "s", ordinal: 5 }, () => released.push("now"));
  assert.deepEqual(released, ["now"]);
});
