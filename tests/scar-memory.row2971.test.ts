// specs/scar-memory.md: a scar needs evidence, is recalled for a similar task, counts recurrences, retires, and
// a model never verifies its own scar.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { ScarBook, renderScarsForPrompt } from "../packages/shared/src/scar-memory.ts";

const input = {
  mistake: "Ran pnpm test from the repo root and it hit the wrong workspace.",
  cause: "The package has its own test script.",
  lesson: "Run tests with pnpm --filter <package> test.",
  triggers: ["run tests", "pnpm test"],
  evidence: [{ kind: "tool_failure" as const, ref: "Bash call_12 exit 1" }],
};

test("a scar needs evidence; a model records it unverified, the Host can verify it", () => {
  const book = new ScarBook(new GraphMemory());
  assert.throws(() => book.record({ ...input, evidence: [] }), /evidence/u);
  const modelScar = book.record(input).scar;
  assert.equal(modelScar.verified, false);
  assert.equal(modelScar.recurrence, 1);
  const hostBook = new ScarBook(new GraphMemory());
  assert.equal(hostBook.record(input, "system").scar.verified, true);
});

test("the same lesson recorded again is a recurrence with the new evidence, not a second scar", () => {
  const book = new ScarBook(new GraphMemory());
  book.record(input);
  const again = book.record({ ...input, evidence: [{ kind: "test_failure", ref: "CI run 88" }] });
  assert.equal(again.created, false);
  assert.equal(again.scar.recurrence, 2);
  assert.deepEqual(again.scar.evidence.map((entry) => entry.ref), ["Bash call_12 exit 1", "CI run 88"]);
  assert.equal(book.all().length, 1);
});

test("recall brings back scars for a similar task, best first, and never retired ones", () => {
  const book = new ScarBook(new GraphMemory());
  const first = book.record(input).scar;
  book.record({
    mistake: "Edited a generated file by hand.", cause: "It is rebuilt on every build.", lesson: "Change the generator, not the output.",
    triggers: ["generated file"], evidence: [{ kind: "user_correction", ref: "user: that file is generated" }],
  });
  assert.deepEqual(book.recall("please run tests for the parser").map((scar) => scar.id), [first.id]);
  assert.deepEqual(book.recall("write a poem about autumn"), []);
  book.retire(first.id, "The root script now forwards to the package.");
  assert.deepEqual(book.recall("please run tests for the parser"), []);
});

test("the prompt reminder is bounded, marks unverified scars and says to re-check", () => {
  const book = new ScarBook(new GraphMemory());
  const scar = book.record(input).scar;
  const text = renderScarsForPrompt([scar]);
  assert.match(text, /Re-check each/u);
  assert.match(text, /recorded by the agent, unverified/u);
  assert.ok(renderScarsForPrompt([scar], 80).length <= 80);
  assert.equal(renderScarsForPrompt([]), "");
});

test("scars survive a graph snapshot and restore", () => {
  const graph = new GraphMemory();
  new ScarBook(graph).record(input, "system");
  const restored = new ScarBook(GraphMemory.restore(graph.snapshot()));
  assert.equal(restored.all().length, 1);
  assert.equal(restored.all()[0]?.verified, true);
});
