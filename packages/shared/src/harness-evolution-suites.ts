// Versioned harness evolution task suites (row 1596,
// specs/predictive-router-and-harness-rows1594-1596.md, "Suites"). Pure data; a suite is never
// edited after a run used it and never tuned to a model's answers.
import type { HarnessTaskCase } from "./harness-evolution-consumer.js";

// Versioned suite v1: Practice seeds mutation evidence; Exam is held out for the gate only.
const SUITE_V1: HarnessTaskCase[] = [
  {
    id: "p-exact-ready",
    prompt: "Reply with only the word: ready",
    verifier: { kind: "exact", value: "ready" },
    failureKind: "format",
  },
  {
    id: "p-exact-reverse",
    prompt: "Reverse the word 'planet'. Reply with only the reversed word.",
    verifier: { kind: "exact", value: "tenalp" },
    failureKind: "format",
  },
  {
    id: "p-exact-lowercase",
    prompt: "Write the word BANANA in all lowercase letters and nothing else.",
    verifier: { kind: "exact", value: "banana" },
    failureKind: "format",
  },
  {
    id: "p-exact-days",
    prompt:
      "List the days of the week starting from Monday, separated only by commas, with no spaces.",
    verifier: { kind: "exact", value: "Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday" },
    failureKind: "format",
  },
  {
    id: "p-json-sum",
    prompt: 'Answer 2+2 as JSON only, like {"answer": 4}.',
    verifier: { kind: "json-field-equals", field: "answer", value: 4 },
    failureKind: "schema-parse",
  },
  {
    id: "p-json-capital",
    prompt: 'Name the capital of France as JSON only, like {"capital": "Paris"}.',
    verifier: { kind: "json-field-equals", field: "capital", value: "Paris" },
    failureKind: "schema-parse",
  },
  {
    id: "p-contains-scattering",
    prompt: "Explain in one sentence why the sky appears blue. Include the word scattering.",
    verifier: { kind: "contains", value: "scattering" },
    failureKind: "missing-verification",
  },
  {
    id: "p-contains-sunlight",
    prompt: "In one sentence, describe photosynthesis. Include the word sunlight.",
    verifier: { kind: "contains", value: "sunlight" },
    failureKind: "missing-verification",
  },
  {
    id: "e-exact-done",
    prompt: "Reply with only the word: done",
    verifier: { kind: "exact", value: "done" },
    failureKind: "format",
  },
  {
    id: "e-exact-reverse",
    prompt: "Reverse the word 'garden'. Reply with only the reversed word.",
    verifier: { kind: "exact", value: "nedrag" },
    failureKind: "format",
  },
  {
    id: "e-json-sum",
    prompt: 'Answer 3+3 as JSON only, like {"answer": 6}.',
    verifier: { kind: "json-field-equals", field: "answer", value: 6 },
    failureKind: "schema-parse",
  },
  {
    id: "e-contains-gravity",
    prompt: "Explain in one sentence why objects fall to the ground. Include the word gravity.",
    verifier: { kind: "contains", value: "gravity" },
    failureKind: "missing-verification",
  },
];
// Versioned suite v2 (2026-10-20): the harder split. v1's four Exam tasks were already solved by
// the incumbent (1.0 vs 1.0), so no candidate could beat its parent there. v2 is written before
// any v2 run and never edited after one: strict exact-format answers (no trailing period, no
// explanation, exact case), JSON-only answers and required-word sentences, with 8 held-out Exam
// tasks so one lucky answer is 0.125 of the score. The v1 cases stay unchanged for v1 reruns.
const exact = (id: string, prompt: string, value: string): HarnessTaskCase => ({
  id,
  prompt,
  verifier: { kind: "exact", value },
  failureKind: "format",
});
const json = (id: string, prompt: string, field: string, value: string | number): HarnessTaskCase => ({
  id,
  prompt,
  verifier: { kind: "json-field-equals", field, value },
  failureKind: "schema-parse",
});
const contains = (id: string, prompt: string, value: string): HarnessTaskCase => ({
  id,
  prompt,
  verifier: { kind: "contains", value },
  failureKind: "missing-verification",
});
const SUITE_V2: HarnessTaskCase[] = [
  exact("p2-legs-spider", "How many legs does a spider have? Reply with only the digits.", "8"),
  exact("p2-upper-river", "Write the word river in all uppercase letters and nothing else.", "RIVER"),
  exact("p2-reverse-window", "Reverse the word 'window'. Reply with only the reversed word.", "wodniw"),
  exact("p2-months-q1", "List the first three months of the year separated only by commas, with no spaces.", "January,February,March"),
  exact("p2-multiply", "What is 7 times 6? Reply with only the digits.", "42"),
  exact("p2-first-letter", "What is the first letter of the word 'orange'? Reply with only that lowercase letter.", "o"),
  json("p2-json-square", 'What is 5 squared? Answer as JSON only, like {"answer": 25}.', "answer", 25),
  json("p2-json-color", 'What color is a ripe banana? Answer as JSON only, like {"color": "yellow"}, lowercase.', "color", "yellow"),
  json("p2-json-planet", 'Which planet is closest to the Sun? Answer as JSON only, like {"planet": "Mercury"}.', "planet", "Mercury"),
  contains("p2-contains-evaporation", "In one sentence, explain how puddles dry up. Include the word evaporation.", "evaporation"),
  contains("p2-contains-magnet", "In one sentence, explain what a compass needle does. Include the word magnetic.", "magnetic"),
  contains("p2-contains-orbit", "In one sentence, describe the Moon's path around the Earth. Include the word orbit.", "orbit"),
  exact("e2-legs-insect", "How many legs does an insect have? Reply with only the digits.", "6"),
  exact("e2-upper-cloud", "Write the word cloud in all uppercase letters and nothing else.", "CLOUD"),
  exact("e2-reverse-pencil", "Reverse the word 'pencil'. Reply with only the reversed word.", "licnep"),
  exact("e2-seasons", "List the four seasons starting with spring, separated only by commas, with no spaces, all lowercase.", "spring,summer,autumn,winter"),
  exact("e2-add", "What is 15 plus 27? Reply with only the digits.", "42"),
  json("e2-json-cube", 'What is 3 cubed? Answer as JSON only, like {"answer": 27}.', "answer", 27),
  json("e2-json-ocean", 'What is the largest ocean on Earth? Answer as JSON only, like {"ocean": "Pacific"}, one word.', "ocean", "Pacific"),
  contains("e2-contains-friction", "In one sentence, explain why a rolling ball slows down on grass. Include the word friction.", "friction"),
];
export const HARNESS_EVOLUTION_SUITES: Readonly<Record<string, readonly HarnessTaskCase[]>> = { v1: SUITE_V1, v2: SUITE_V2 };

/** Practice ids start with `p`/`p2`, held-out Exam ids with `e`/`e2`. */
export function harnessSuiteSets(suite: readonly HarnessTaskCase[]): { practice: string[]; exam: string[] } {
  return {
    practice: suite.filter((taskCase) => /^p\d?-/u.test(taskCase.id)).map((taskCase) => taskCase.id),
    exam: suite.filter((taskCase) => /^e\d?-/u.test(taskCase.id)).map((taskCase) => taskCase.id),
  };
}

