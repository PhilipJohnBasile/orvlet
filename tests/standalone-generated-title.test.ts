import assert from "node:assert/strict";
import test from "node:test";
import {
  extractCompletedGeneratedTitle,
  extractGeneratedTitle,
  titleFromFirstMessage,
} from "../apps/orvlet-cli/packages/core/src/runtime/helpers/generated-title.ts";

test("titles are extracted from the output shapes small local models produce", () => {
  const cases: Array<[string, string]> = [
    ['{"title":"Say hello (beta one)"}', "Say hello (beta one)"],
    // Malformed JSON seen from Llama 3.2 1B: the closing quote is missing.
    ['{"title":"Say hello (beta one)}', "Say hello (beta one)"],
    // Truncated mid-value.
    ['{"title": "Explain Rayleigh scatter', "Explain Rayleigh scatter"],
    ['```json\n{"title":"Fix login redirect"}\n```', "Fix login redirect"],
    ['```\n{"title": "Fix login redirect"', "Fix login redirect"],
    [
      '<think>The user wants a title.</think>\n{"title":"Plan database migration"}',
      "Plan database migration",
    ],
    ['Here is the title: {"title":"Refactor auth module"} Hope it helps', "Refactor auth module"],
    ['Title: "Blue sky explanation."', "Blue sky explanation"],
    ['"Sky color question"', "Sky color question"],
    ["**Why the sky is blue**", "Why the sky is blue"],
    ["# Deploy checklist\nMore text", "Deploy checklist"],
    ["{'title': 'Single quoted title'}", "Single quoted title"],
    ['{"title":"Escaped \\"quote\\" inside"}', 'Escaped "quote" inside'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(extractGeneratedTitle(raw), expected, raw);
  }
});

test("output without a usable title yields null so the caller can fall back", () => {
  for (const raw of [
    "",
    "   ",
    "{}",
    '{"title":""}',
    "<think>still reasoning",
    "```json\n```",
    "...",
    '{"title":"',
  ])
    assert.equal(extractGeneratedTitle(raw), null, JSON.stringify(raw));
});

test("titles never contain raw JSON punctuation and are length-capped at a word boundary", () => {
  const long = `{"title":"${"word ".repeat(40)}end"}`;
  const title = extractGeneratedTitle(long)!;
  assert.ok(Array.from(title).length <= 80, title);
  assert.ok(title.endsWith("…"));
  assert.doesNotMatch(title, /[{}"]/);
});

test("the first-message fallback collapses whitespace and truncates", () => {
  assert.equal(
    titleFromFirstMessage("  Explain   why\nthe sky is blue.  "),
    "Explain why the sky is blue",
  );
  const fallback = titleFromFirstMessage("please ".repeat(50))!;
  assert.ok(Array.from(fallback).length <= 80);
  assert.equal(titleFromFirstMessage("   "), null);
});

test("a title reply cut off by the output limit is not used", () => {
  const reasoning =
    "Okay, the user wants me to generate a concise title for a coding session about calming colors. " +
    "Let me think about the primary intent. The title should be three to seven words and it should";
  assert.equal(extractCompletedGeneratedTitle(reasoning, "length"), null);
  assert.equal(extractCompletedGeneratedTitle("Calming colors in interiors", "stop"), "Calming colors in interiors");
});

test("row 1648: a summary's <analysis> block or stray markup never becomes the title", () => {
  // The 1648-02 screenshot showed "<analysis>Conversation summary.</analysis>" as a task title.
  assert.equal(extractGeneratedTitle("<analysis>Conversation summary.</analysis>"), null);
  assert.equal(
    extractGeneratedTitle('<analysis>Thinking about it.</analysis>\n{"title":"Lighthouse notes"}'),
    "Lighthouse notes",
  );
  assert.equal(extractGeneratedTitle("<summary>Lighthouse notes</summary>"), "Lighthouse notes");
  assert.equal(extractGeneratedTitle("Compare a<b and c>d"), "Compare a<b and c>d");
});
