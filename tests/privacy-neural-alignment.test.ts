// Run with: pnpm exec tsx --test tests/privacy-neural-alignment.test.ts
// The privacy filter's neural lane (specs/privacy-filter.md, "Neural detection"): exact character
// spans from a token classifier's WordPiece tokens. The reference tokens and offsets come from the
// original Hugging Face `tokenizers` library for the checkpoint the lane qualifies
// (tests/fixtures/privacy-neural/make-tokenizer-fixture.py): Unicode accents, CJK, emoji, control and
// zero-width characters, punctuation runs and long words.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  NeuralAlignmentError,
  alignNeuralTokens,
  bertBasicWords,
  detectPrivacyFilterSpans,
  evaluateNeuralSpans,
  neuralSpansFromTokens,
  neuralTextChunks,
  PrivacyRedactionMap,
  type NeuralTokenLabel,
} from "../packages/shared/src/privacy-filter/index.ts";

const reference = JSON.parse(readFileSync(new URL("./fixtures/privacy-neural/tokenizer-reference.json", import.meta.url), "utf8")) as {
  cases: Array<{ text: string; tokens: string[]; offsets: [number, number][]; special: boolean[] }>;
};

const labelled = (tokens: string[], special: boolean[], labels: string[] = []): NeuralTokenLabel[] =>
  tokens.map((token, index) => ({ token, special: special[index]!, label: labels[index] ?? "O", probability: 0.9 }));

test("every word starts where the reference tokenizer's first token of it starts", () => {
  for (const item of reference.cases) {
    const words = bertBasicWords(item.text, { lowercase: true });
    const aligned = alignNeuralTokens(words, labelled(item.tokens, item.special));
    // The reference offset of each word's first token is the word's start.
    let tokenIndex = 1;
    for (const entry of aligned) {
      assert.equal(entry.word.start, item.offsets[tokenIndex]![0], `${item.text}: ${entry.word.normalized}`);
      const lastToken = tokenIndex + entry.tokens.length - 1;
      assert.equal(entry.word.end, item.offsets[lastToken]![1], `${item.text}: end of ${entry.word.normalized}`);
      tokenIndex += entry.tokens.length;
    }
    assert.equal(tokenIndex, item.tokens.length - 1, item.text);
  }
});

test("a tokenizer that differs from the model of it fails alignment instead of guessing", () => {
  const item = reference.cases[0]!;
  const changed = [...item.tokens];
  changed[2] = "jon";
  assert.throws(() => alignNeuralTokens(bertBasicWords(item.text, { lowercase: true }), labelled(changed, item.special)), NeuralAlignmentError);
  assert.throws(
    () => alignNeuralTokens(bertBasicWords(item.text, { lowercase: true }), labelled(item.tokens.slice(0, -2).concat("[SEP]"), item.special)),
    NeuralAlignmentError,
  );
  assert.throws(() => alignNeuralTokens(bertBasicWords(item.text, { lowercase: false }), labelled(item.tokens, item.special)), NeuralAlignmentError);
});

test("BIO labels become exact spans of the original text, with categories, thresholds and overlaps", () => {
  const item = reference.cases[1]!; // Dana O'Brien-Smith lives at 12 Elm Street, Springfield, IL 62704.
  const labels = item.tokens.map((token) =>
    ({ dana: "B-PERSON", o: "I-PERSON", "'": "I-PERSON", brien: "I-PERSON", "-": "I-PERSON", smith: "I-PERSON",
      "12": "B-LOCATION", elm: "I-LOCATION", street: "I-LOCATION", springfield: "B-LOCATION" } as Record<string, string>)[token] ?? "O",
  );
  const spans = neuralSpansFromTokens(item.text, labelled(item.tokens, item.special, labels), {
    categories: ["person", "location"],
    minScore: 0.5,
    lowercase: true,
  });
  assert.deepEqual(spans.map((span) => [span.category, span.value]), [
    ["person", "Dana O'Brien-Smith"],
    ["location", "12 Elm Street"],
    ["location", "Springfield"],
  ]);
  // Every word tagged B- of the same type and separated by a space is one span; a trailing comma is not part of it.
  const first = reference.cases[0]!; // Contact John Smith at john@example.com tomorrow.
  const bLabels = first.tokens.map((token) => (token === "john" || token === "smith" ? "B-PERSON" : "O"));
  assert.deepEqual(
    neuralSpansFromTokens(first.text, labelled(first.tokens, first.special, bLabels), { categories: ["person"], minScore: 0.5, lowercase: true }).map((span) => span.value),
    ["John Smith", "john"],
  );
  const commaLabels = item.tokens.map((token) => (token === "springfield" || token === "," ? "B-LOCATION" : "O"));
  commaLabels[item.tokens.indexOf("springfield") + 1] = "I-LOCATION";
  assert.deepEqual(
    neuralSpansFromTokens(item.text, labelled(item.tokens, item.special, commaLabels), { categories: ["location"], minScore: 0.5, lowercase: true }).map((span) => span.value),
    ["Springfield"],
  );
  assert.deepEqual(
    neuralSpansFromTokens(item.text, labelled(item.tokens, item.special, labels), { categories: ["person"], minScore: 0.5, lowercase: true }).length,
    1,
    "categories the user did not choose are not redacted",
  );
  assert.equal(
    neuralSpansFromTokens(item.text, labelled(item.tokens, item.special, labels), { categories: ["person", "location"], minScore: 0.95, lowercase: true }).length,
    0,
    "spans below the threshold are dropped",
  );
  // Deterministic detections win where they overlap; neural spans fill the rest.
  const text = "Mail Dana Smith at dana@example.com";
  const neural = [
    { start: 5, end: 15, category: "person" as const, value: "Dana Smith" },
    { start: 19, end: 23, category: "person" as const, value: "dana" },
  ];
  assert.deepEqual(
    detectPrivacyFilterSpans(text, { neural }).map((span) => [span.category, span.value]),
    [["person", "Dana Smith"], ["email", "dana@example.com"]],
  );
  const map = new PrivacyRedactionMap();
  assert.equal(map.mask(text, { neural }).text, "Mail [PERSON_1] at [EMAIL_1]");
  assert.equal(map.unmask("Hello [PERSON_1]"), "Hello Dana Smith");
  assert.deepEqual(detectPrivacyFilterSpans(text, { neural: [{ start: 0, end: 4, category: "person", value: "wrong" }] }).map((s) => s.category), ["email"], "a span whose value does not match the text is ignored");
});

test("long text is cut at white space so spans keep their offsets", () => {
  const text = `${"word ".repeat(400)}Dana Smith`;
  const chunks = neuralTextChunks(text, 1000);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.map((chunk) => chunk.text).join(""), text);
  for (const chunk of chunks) assert.equal(text.slice(chunk.offset, chunk.offset + chunk.text.length), chunk.text);
  assert.ok(chunks.every((chunk) => !/\S$/u.test(chunk.text) || chunk.offset + chunk.text.length === text.length), "never inside a word");
});

test("precision and recall per category, exact and overlapping", () => {
  const result = evaluateNeuralSpans(
    [
      { start: 0, end: 4, category: "person" },
      { start: 10, end: 20, category: "location" },
    ],
    [
      { start: 0, end: 4, category: "person" },
      { start: 12, end: 20, category: "location" },
      { start: 30, end: 34, category: "person" },
    ],
  );
  const person = result.find((item) => item.category === "person")!;
  const location = result.find((item) => item.category === "location")!;
  assert.deepEqual([person.precision, person.recall], [0.5, 1]);
  assert.deepEqual([location.precision, location.recall, location.overlapPrecision, location.overlapRecall], [0, 0, 1, 1]);
});
