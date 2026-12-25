// Row 1471 real-model qualification graders (specs/intelligent-answers.md, "Real-model qualification").
// Run with: pnpm exec tsx --test packages/ui/test/interactiveAnswerLinkedQualification.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { gradeLinkedWhatIf } from "../src/visualization/interactiveAnswerLinkedQualification.js";
import {
  INTERACTIVE_ANSWER_LINKED_WHATIF_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  scoreQualificationAnswer,
  summarizeQualification,
} from "../src/visualization/interactiveAnswerQualification.js";
import type { WhatIfComponent } from "../src/visualization/interactiveAnswerWhatIfModel.js";

type Record_ = Record<string, unknown> & { inputs: Array<Record<string, unknown>> };
const fixture = Object.fromEntries(
  readFileSync(new URL("../../../tests/fixtures/interactive-answer-whatif-cases.jsonl", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record_)
    .map((record) => [record.id as string, record]),
);

// Known-good cards with exactly the prompts' numbers, built from the reviewed fixture cards.
const sampling: Record_ = {
  ...fixture.clt!,
  inputs: [{ ...fixture.clt!.inputs[0], max: 100 }],
  presets: [5, 30, 100].map((n) => ({ label: `${n} rolls`, values: { n } })),
};
const gdp: Record_ = { ...fixture.gdp!, inputs: fixture.gdp!.inputs.map((input) => (input.id === "g" ? { ...input, value: 4.6 } : input)) };
const monty = fixture.monty!;
const retirement: Record_ = {
  id: "retire",
  type: "whatif",
  title: "Retirement savings",
  summary: "$6,000 at the end of each year, compounded yearly; no fees or inflation.",
  inputs: [{ id: "rate", kind: "range", label: "Annual return %", value: 7, min: 0, max: 10, step: 0.5 }],
  steps: 30,
  state: [{ id: "balance", label: "Balance", initial: 0, next: ["add", ["mul", "balance", ["add", 1, ["div", "rate", 100]]], 6000] }],
  x: { label: "Year" },
  mark: "bar",
  series: [
    { label: "Contributions", expression: ["mul", 6000, "t"] },
    { label: "Growth", expression: ["sub", "balance", ["mul", 6000, "t"]] },
  ],
  outputs: [
    { label: "Final balance", expression: "balance", prefix: "$", precision: 0 },
    { label: "Contributions", expression: ["mul", 6000, "t"], prefix: "$", precision: 0 },
    { label: "Growth", expression: ["sub", "balance", ["mul", 6000, "t"]], prefix: "$", precision: 0 },
  ],
};

const card = (record: unknown) => {
  const parsed = parseInteractiveAnswer(JSON.stringify(record));
  assert.deepEqual(parsed.errors, []);
  return parsed.components[0] as WhatIfComponent;
};
const fenced = (record: unknown) => `Here is a card you can adjust to see each case.\n\n\`\`\`orvlet-ui\n${JSON.stringify(record)}\n\`\`\``;

test("known-good cards pass every linked case through the real scorer", () => {
  const good = { "linked-sampling": sampling, "linked-gdp": gdp, "linked-monty": monty, "linked-retirement": retirement };
  const scores = INTERACTIVE_ANSWER_LINKED_WHATIF_CASES.map((testCase) =>
    scoreQualificationAnswer(testCase, [fenced(good[testCase.id as keyof typeof good])]),
  );
  for (const score of scores) assert.deepEqual(score.reasons, [], score.caseId);
  const summary = summarizeQualification(scores, INTERACTIVE_ANSWER_LINKED_WHATIF_CASES, 1);
  assert.equal(summary.authoring.qualified, true);
  assert.equal(summary.corpusVersion, 1);
  assert.equal(new Set([...INTERACTIVE_ANSWER_LINKED_WHATIF_CASES, ...INTERACTIVE_ANSWER_QUALIFICATION_CASES].map((entry) => entry.id)).size, 19);
  assert.ok(INTERACTIVE_ANSWER_LINKED_WHATIF_CASES.every((entry) => !/orvlet-ui/iu.test(entry.prompt)), "prompts never name the format");
});

test("each grader fails cards that miss its known case, and says why", () => {
  // Sampling: no 100-roll preset; a caption that leaves out the standard error.
  assert.match(gradeLinkedWhatIf(card(fixture.clt), "samplingDistribution").join(" "), /presets for 5, 30 and 100/u);
  const silent = { ...sampling, notes: [{ text: "Averages of {n} rolls." }] };
  assert.match(gradeLinkedWhatIf(card(silent), "samplingDistribution").join(" "), /No caption states the 5-roll standard error/u);
  // GDP: the fixture's government spending is 4.7, so the total is wrong.
  assert.match(gradeLinkedWhatIf(card(fixture.gdp), "gdpShare").join(" "), /No input starts at 4.6.*total 27.80/u);
  // Monty Hall: a sampled version, and a version whose explanation names the wrong door.
  const sampled = { ...monty, notes: [...((monty.notes as unknown[]) ?? []), { text: "Sampled", when: ["lt", ["rand", 1], 2] }] };
  assert.match(gradeLinkedWhatIf(card(sampled), "montyHall").join(" "), /use rand/u);
  const mute = { ...monty, notes: [{ text: "Pick a door." }] };
  assert.match(gradeLinkedWhatIf(card(mute), "montyHall").join(" "), /host opens Door 3/u);
  // Retirement: growth that stays positive at 0%.
  const leaky = {
    ...retirement,
    series: [retirement.series![0], { label: "Growth", expression: ["add", 1, ["sub", "balance", ["mul", 6000, "t"]]] }],
  } as unknown as Record_;
  assert.match(gradeLinkedWhatIf(card(leaky), "zeroReturn").join(" "), /plotted "Growth" is not zero/u);
  const score = scoreQualificationAnswer(INTERACTIVE_ANSWER_LINKED_WHATIF_CASES[3]!, [fenced(leaky)]);
  assert.equal(score.passed, false);
  assert.ok(score.reasons.some((reason) => reason.includes("content check (linkedWhatIf)")));
});
