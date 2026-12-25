// Row 1954: structured parser rejections and the local refusal log's pure rules.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  appendCardRefusals,
  cardRefusalCountsByModel,
  cardSourceFingerprint,
  CARD_REFUSAL_LOG_MAX_ENTRIES,
  EMPTY_CARD_REFUSAL_LOG,
  normalizeCardRefusalLog,
} from "../src/lib/cardRefusalLog.js";
import { parseInteractiveAnswer, type CalculatorComponent } from "../src/visualization/interactiveAnswer.js";

const fixtureSource = readFileSync(
  new URL("../../../tests/fixtures/interactive-answer-data.jsonl", import.meta.url),
  "utf8",
);
const calculator = JSON.parse(fixtureSource.trim().split("\n")[0]!) as CalculatorComponent;

test("a refused record yields its claimed type and first field path", () => {
  const bad = { ...calculator, action: "Bash" };
  const parsed = parseInteractiveAnswer(JSON.stringify(bad));
  assert.equal(parsed.components.length, 0);
  assert.equal(parsed.rejections.length, 1);
  assert.equal(parsed.rejections[0]?.line, 1);
  assert.equal(parsed.rejections[0]?.cardType, "calculator");
});

test("a record with a bad nested field names that field's path", () => {
  const bad = { ...calculator, outputs: [{ label: "Bad", expression: "unknownInput" }] };
  const parsed = parseInteractiveAnswer(JSON.stringify(bad));
  assert.equal(parsed.rejections.length, 1);
  assert.match(parsed.rejections[0]?.firstFieldPath ?? "", /outputs/);
});

test("unparseable and type-less records refuse with no claimed type", () => {
  const notJson = parseInteractiveAnswer("{oops");
  assert.deepEqual(notJson.rejections, [{ line: 1, cardType: null, firstFieldPath: "" }]);
  const noType = parseInteractiveAnswer(JSON.stringify({ hello: "world" }));
  assert.equal(noType.rejections[0]?.cardType, null);
});

test("a repeated component id refuses at the id field", () => {
  const line = JSON.stringify(calculator);
  const parsed = parseInteractiveAnswer(`${line}\n${line}`);
  assert.equal(parsed.components.length, 1);
  assert.deepEqual(parsed.rejections, [{ line: 2, cardType: "calculator", firstFieldPath: "id" }]);
});

test("a valid answer has no rejections and keeps its errors empty", () => {
  const parsed = parseInteractiveAnswer(JSON.stringify(calculator));
  assert.equal(parsed.components.length, 1);
  assert.deepEqual(parsed.rejections, []);
  assert.deepEqual(parsed.errors, []);
});

test("append dedupes per source, caps entries and counts per model", () => {
  const fingerprint = cardSourceFingerprint("scope", "source-a");
  const rejection = { cardType: "quiz", firstFieldPath: "options" };
  const once = appendCardRefusals(EMPTY_CARD_REFUSAL_LOG, {
    fingerprint,
    at: 1000,
    model: "qwen-x",
    profile: "orvlet-engine",
    rejections: [rejection],
  });
  assert.equal(once.entries.length, 1);
  const again = appendCardRefusals(once, {
    fingerprint,
    at: 2000,
    model: "qwen-x",
    rejections: [rejection],
  });
  assert.equal(again, once, "the same source is never recounted");

  let log = once;
  for (let index = 0; index < CARD_REFUSAL_LOG_MAX_ENTRIES + 20; index += 1) {
    log = appendCardRefusals(log, {
      fingerprint: `fp-${index}`,
      at: 3000 + index,
      model: index % 2 ? "flint" : "qwen-x",
      rejections: [rejection],
    });
  }
  assert.equal(log.entries.length, CARD_REFUSAL_LOG_MAX_ENTRIES);
  const counts = cardRefusalCountsByModel(log);
  assert.equal(counts.reduce((sum, entry) => sum + entry.count, 0), CARD_REFUSAL_LOG_MAX_ENTRIES);
  assert.ok((counts[0]?.count ?? 0) >= (counts[1]?.count ?? 0), "counts sort most-first");
});

test("stored data normalizes field by field and drops unusable entries", () => {
  const log = normalizeCardRefusalLog({
    entries: [
      { at: 5, model: "m1", profile: "p1", cardType: "form", firstFieldPath: "fields.0" },
      { at: "never", model: "m2" },
      { at: 6 },
      "junk",
    ],
    seenSourceKeys: ["a", 7, "b"],
  });
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[1]?.model, "unknown");
  assert.deepEqual(log.seenSourceKeys, ["a", "b"]);
  assert.deepEqual(normalizeCardRefusalLog(null), EMPTY_CARD_REFUSAL_LOG);
  assert.deepEqual(normalizeCardRefusalLog("junk"), EMPTY_CARD_REFUSAL_LOG);
});
