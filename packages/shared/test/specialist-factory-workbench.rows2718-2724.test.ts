// Rows 2718-2724 in the Specialists workbench: every tool runs its sample and the acceptance of each
// row holds in the result the user sees.
import assert from "node:assert/strict";
import test from "node:test";
import { SPECIALIST_TOOLS } from "../src/specialist-workbench.js";

const run = async (id: string, patch?: (input: any) => void): Promise<any> => {
  const tool = SPECIALIST_TOOLS.find((entry) => entry.id === id)!;
  const input = JSON.parse(tool.sample);
  patch?.(input);
  return tool.run(input);
};

test("rows 2718-2724 have workbench tools whose samples run", async () => {
  const rows = new Set(SPECIALIST_TOOLS.flatMap((tool) => tool.rows));
  for (const row of [2718, 2719, 2720, 2721, 2723, 2724]) assert.ok(rows.has(row), `row ${row} has a tool`);
  for (const tool of SPECIALIST_TOOLS) assert.notEqual(await tool.run(JSON.parse(tool.sample)), undefined, tool.id);
});

test("2718: the audit records both rates; an audited gate filters and picks, a leaky one is refused", async () => {
  const result = await run("gate-audit");
  assert.equal(result.audit.receipt.falsePositiveRate, 0);
  assert.equal(result.audit.receipt.falseNegativeRate, 0);
  assert.equal(result.audit.usable, true);
  assert.equal(result.attach.filter.kept.length, 1);
  assert.equal(result.attach.filter.dropped.length, 1);
  assert.equal(result.attach.filter.receipt.falsePositiveRate, 0);
  assert.equal(result.attach.bestOfN.index, 1);
  assert.equal(result.attach.bestOfN.answer, "fix: choose this one");
  assert.equal(result.leakyAudit.usable, false);
  assert.match(result.refusals.filter, /not attachable/u);
  assert.match(result.refusals.bestOfN, /not attachable/u);
});

test("2719: the verifier runs k times per question and the band receipt records the counts", async () => {
  const result = await run("difficulty-band");
  assert.equal(result.measured.length, 4);
  assert.ok(result.measured.every((entry: { runs: number }) => entry.runs === 4));
  assert.deepEqual(result.receipt.band, { min: 0.25, max: 0.75 });
  assert.deepEqual([result.receipt.total, result.receipt.kept, result.receipt.tooEasy, result.receipt.tooHard], [4, 2, 1, 1]);
  assert.equal(result.receipt.keptQuestions.length, 2);
  assert.match(result.answerSource, /base model/u);
});

test("2720: the composite beats every single gate on false positives and exports a small judge", async () => {
  const result = await run("composite-gate");
  assert.ok(Object.values(result.report.single).every((entry: any) => entry.falsePositiveRate > 0));
  assert.equal(result.report.composite.falsePositiveRate, 0);
  assert.equal(result.report.beatsEverySingleGateOnFalsePositives, true);
  assert.ok(result.judgeBytes < 2000);
  assert.deepEqual(result.scores.map((entry: any) => entry.accepted), [true, false, false]);
});

test("2721: round 4 is refused without external information; the allowed ledger starts it", async () => {
  const result = await run("round-guard");
  assert.equal(result.refusedAt, 4);
  assert.match(result.refusal, /Round 4 and later/u);
  assert.deepEqual(result.rounds.map((entry: { externalItems: number }) => entry.externalItems), [0, 0, 0]);
  assert.equal(result.allowed.next.round, 4);
  assert.deepEqual(result.allowed.rounds.map((entry: { externalItems: number }) => entry.externalItems), [4, 12, 7]);
});

test("2723: a failed or unverifiable answer is never presented as verified", async () => {
  const result = await run("answer-status");
  assert.equal(result.cases.verified.label, "verified");
  assert.match(result.cases.verified.presented, /^Status: verified/u);
  assert.equal(result.cases.failed.label, "failed");
  assert.match(result.cases.failed.presented, /^Status: failed/u);
  assert.doesNotMatch(result.cases.failed.presented.split("\n")[0]!, /verified/u);
  assert.equal(result.cases.unverifiable.label, "unverifiable");
  assert.match(result.cases.unverifiable.presented, /^Status: unverifiable/u);
  assert.doesNotMatch(result.cases.unverifiable.presented.split("\n")[0]!, /verified/u);
});

test("2724: every domain canon pack has a usable audit and one can be enabled", async () => {
  const result = await run("canon-pack");
  assert.equal(result.domains.length, 9);
  assert.equal(result.packs.length, 9);
  assert.ok(result.packs.every((pack: any) => pack.audit.usable === true && pack.audit.falsePositiveRate === 0 && pack.audit.falseNegativeRate === 0));
  assert.equal(result.enabled.domain, "art");
  assert.match(result.enabled.system, /tradition of/u);
  assert.equal(result.enabled.tasks.length, 3);
  const unknown = await run("canon-pack", (input) => { input.domain = "calligraphy"; }).then(() => null, (error: Error) => error.message);
  assert.match(String(unknown), /Unknown domain/u);
});
