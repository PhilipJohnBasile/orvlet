// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/persona-isolation.test.ts
// specs/worktrees.md, "Dynamic workflow actors": `agent(name, { isolation: "worktree" })` compiles
// against the facade, any other isolation value fails the run, and the engine keeps an actor's
// driver-written worktree in the journal when it rewrites the actor record (after the session is
// created, and when a resumed run creates the actor again).
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWorkflowScript } from "../src/analysis/analyze.ts";
import { InMemoryJournalStore } from "../src/engine/journal-memory.ts";
import { WorkflowEngine } from "../src/engine/engine.ts";
import { personaIsolationError } from "../src/engine/persona.ts";
import type { WorkflowDriver } from "../src/engine/types.ts";

const RUN_ID = "run_isolation";
const WORKTREE = { path: "/wt/actor-a", branch: "orvlet/workflow-a", baseCommit: "abc123" };

test("a persona with isolation: \"worktree\" compiles; other values do not", () => {
  const ok = analyzeWorkflowScript(
    `phase("Work");\nconst out = await agent("worker", { system: "You edit.", isolation: "worktree" }).ask("Edit it.");\nreturn out;`,
  );
  assert.deepEqual(ok.diagnostics.map((diagnostic) => diagnostic.message), []);
  const wrong = analyzeWorkflowScript(
    `phase("Work");\nconst out = await agent("worker", { isolation: "clone" }).ask("x");\nreturn out;`,
  );
  assert.equal(wrong.ok, false, "only \"worktree\" is accepted");
  assert.equal(personaIsolationError({ isolation: "worktree" }, "a#0"), undefined);
  assert.equal(personaIsolationError({}, "a#0"), undefined);
  assert.equal(personaIsolationError({ isolation: "clone" } as never, "a#0")?.code, "InvalidActorIsolation");
});

function engineWith(journal: InMemoryJournalStore) {
  const driver: WorkflowDriver = {
    journal,
    async createActorSession(actor) {
      // As the host driver does for an isolated actor: journal its worktree first.
      const current = journal.getActor(RUN_ID, actor.siteId, actor.ordinal);
      journal.putActor({ ...(current ?? { runId: RUN_ID, siteId: actor.siteId, ordinal: actor.ordinal }), worktree: WORKTREE });
      return { id: `ses_${actor.siteId}_${actor.ordinal}` };
    },
    startAsk() {},
    respondToSubmit() {},
    cancelAsk() {},
    async executeWorldRead() {
      return null;
    },
    emit() {},
  };
  return new WorkflowEngine({
    runId: RUN_ID,
    driver,
    caps: { maxConcurrency: 2 },
    askSpecs: new Map([["work", { typed: false }]]),
    validate: () => [],
    scriptHash: "h1",
  });
}

const flush = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("the engine keeps the driver-written worktree when it rewrites the actor record", async () => {
  const journal = new InMemoryJournalStore();
  const first = engineWith(journal);
  const actor = first.createActor("actorA", "worker", { isolation: "worktree" });
  void first.ask("work", actor, "Edit it.").catch(() => undefined);
  await flush();
  const afterSession = journal.getActor(RUN_ID, "actorA", 1);
  assert.equal(afterSession?.sessionId, "ses_actorA_1");
  assert.deepEqual(afterSession?.worktree, WORKTREE, "kept after the session was created");
  assert.deepEqual(afterSession?.persona, { isolation: "worktree", name: "worker" });

  // A resumed run creates the same actor again over the same journal.
  const resumed = engineWith(journal);
  resumed.createActor("actorA", "worker", { isolation: "worktree" });
  assert.deepEqual(journal.getActor(RUN_ID, "actorA", 1)?.worktree, WORKTREE, "kept when the actor is created again");
});

test("an invalid isolation value fails the run when the actor is created", () => {
  const engine = engineWith(new InMemoryJournalStore());
  assert.throws(() => engine.createActor("actorB", "worker", { isolation: "sandbox" } as never), /isolation must be "worktree"/u);
});
