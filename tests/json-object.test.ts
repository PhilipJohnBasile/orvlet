// Run with: pnpm exec tsx --test tests/json-object.test.ts
// The first JSON object of a model's answer (@orvlet/shared/json-object): recovery from stray
// braces, bounded work, a size cap, and the same implementation for judges, failure proposals and
// task organization.
import assert from "node:assert/strict";
import test from "node:test";
import { JSON_OBJECT_SCAN_MAX_CHARS, firstJsonObject } from "../packages/shared/src/json-object.ts";
import { parseJudgeAnswer } from "../packages/shared/src/evaluation-insights.ts";
import { parseOrganizationAnswer } from "../packages/ui/src/sidebar-tasks/taskOrganization.ts";

const JUDGE = '{"score":5,"reasoning":"ok"}';
const scale = { scaleMin: 1, scaleMax: 5 };

test("finds the first object that parses, skipping prose and braces in strings", () => {
  assert.deepEqual(firstJsonObject('Sure. {"score": 4, "reasoning": "uses } and { inside"} trailing'), {
    score: 4,
    reasoning: "uses } and { inside",
  });
  assert.deepEqual(firstJsonObject('{not json} then {"a": {"b": 1}}'), { a: { b: 1 } });
  assert.equal(firstJsonObject("no object here"), null);
  assert.equal(firstJsonObject("{ unbalanced"), null);
});

test("a stray or unclosed brace before the object does not hide it", () => {
  for (const answer of [`Use the { key. ${JUDGE}`, `Here {Answer: ${JUDGE}}`, `I {think "so} then ${JUDGE}`]) {
    assert.deepEqual(parseJudgeAnswer(answer, scale), { ok: true, score: 5, reasoning: "ok", hardFailures: [] }, answer);
  }
  assert.deepEqual(parseJudgeAnswer(`${"{".repeat(10_000)}\n${JUDGE}`, scale), { ok: true, score: 5, reasoning: "ok", hardFailures: [] });
});

test("the last complete object is the fallback once the front scan gives up", () => {
  assert.deepEqual(firstJsonObject(`${"{x}".repeat(5000)} ${JUDGE}`), { score: 5, reasoning: "ok" });
});

test("hostile answers finish quickly", () => {
  const cases = [
    "{".repeat(128 * 1024),
    "{x}".repeat(64 * 1024),
    `{"a":${"[".repeat(60_000)}`,
    `${"{".repeat(64 * 1024)}${"}".repeat(64 * 1024)}`,
    `{"${"\\\"".repeat(60_000)}`,
    "} {".repeat(80_000),
  ];
  for (const answer of cases) {
    const started = performance.now();
    firstJsonObject(answer);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `${answer.slice(0, 12)}… took ${elapsed.toFixed(0)} ms`);
  }
});

test("only the first 256 KiB of an answer are read", () => {
  assert.equal(firstJsonObject(`${" ".repeat(JSON_OBJECT_SCAN_MAX_CHARS)}{"score": 1}`), null);
  assert.deepEqual(firstJsonObject(`${" ".repeat(1000)}{"score": 1}`), { score: 1 });
});

test("task organization uses the shared parser", () => {
  const parsed = parseOrganizationAnswer('Plan: {"assignments": [], "collections": []}', { tasks: [], collections: [] } as never);
  assert.equal(parsed.ok, true);
});
