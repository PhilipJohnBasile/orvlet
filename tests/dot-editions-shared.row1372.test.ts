// Run with: pnpm exec tsx --test tests/dot-editions-shared.row1372.test.ts
// specs/dots.md, "Daily editions" and "Follow-ups in a research chat": the pure edition and
// follow-up helpers shared by the Host and the renderer.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDotFollowUpPrompt,
  DOT_EDITION_CARD_BODY_MAX,
  DOT_EDITION_CARD_TITLE_MAX,
  DOT_FOLLOW_UP_PREFIX,
  dotCardChatText,
  dotCardFeedbackOf,
  dotCardFeedbackText,
  dotFollowUpRequestSchema,
  dotTurnReports,
  parseDotEditionCards,
} from "../packages/shared/src/dotEditions.ts";
import { DOT_ITEM_MAX_LENGTH } from "../packages/shared/src/dots.ts";

test("an edition has at most five bounded cards; a report without headings is one card", () => {
  const many = Array.from({ length: 8 }, (_, index) => `## Card ${index}\nBody ${index}`).join("\n");
  const cards = parseDotEditionCards(`Intro\n${many}`);
  assert.equal(cards.length, 5);
  assert.deepEqual(cards.map((card) => card.id), ["c0", "c1", "c2", "c3", "c4"]);
  assert.equal(cards[0]?.title, "Card 0");
  const long = parseDotEditionCards(`## ${"t".repeat(300)}\n${"b".repeat(3_000)}`)[0]!;
  assert.equal(long.title.length, DOT_EDITION_CARD_TITLE_MAX);
  assert.equal(long.body.length, DOT_EDITION_CARD_BODY_MAX);
  assert.deepEqual(parseDotEditionCards("Plain report."), [{ id: "c0", title: "Report", body: "Plain report." }]);
  assert.deepEqual(parseDotEditionCards("  "), []);
  assert.equal(parseDotEditionCards("### **Bold** title ##\nx")[0]?.title, "Bold title");
});

test("card feedback is a bounded preference recognised again for its card", () => {
  const text = dotCardFeedbackText("less", "Release notes");
  assert.equal(dotCardFeedbackOf(text, "Release notes"), "less");
  assert.equal(dotCardFeedbackOf(text, "Other"), null);
  assert.equal(dotCardFeedbackOf(dotCardFeedbackText("more", "Release notes"), "Release notes"), "more");
  assert.ok(dotCardFeedbackText("more", "x".repeat(900)).length <= DOT_ITEM_MAX_LENGTH);
  assert.equal(dotCardChatText("Juniper", { title: "T", body: "B" }), "From Juniper's research: T\n\nB");
});

test("a follow-up prompt is fixed, read-only and quotes the user's note; requests are bounded", () => {
  const prompt = buildDotFollowUpPrompt("Juniper", "the tag step");
  assert.ok(prompt.startsWith(`${DOT_FOLLOW_UP_PREFIX}Juniper.`));
  assert.match(prompt, /read-only tools only/u);
  assert.match(prompt, /The user asked you to look at: the tag step/u);
  assert.doesNotMatch(buildDotFollowUpPrompt("Juniper"), /asked you to look at/u);
  assert.equal(dotFollowUpRequestSchema.safeParse({ taskId: "t", delayMinutes: 0 }).success, false);
  assert.equal(dotFollowUpRequestSchema.safeParse({ taskId: "t", delayMinutes: 7 * 24 * 60 + 1 }).success, false);
  assert.equal(dotFollowUpRequestSchema.safeParse({ taskId: "t", delayMinutes: 60, extra: 1 }).success, false);
  assert.equal(dotFollowUpRequestSchema.safeParse({ taskId: "t", delayMinutes: 60, note: "n" }).success, true);
});

test("the first turn is the edition; follow-up turns are found by their prefix", () => {
  assert.deepEqual(
    dotTurnReports([
      { prompt: "Proactive research for Juniper.", report: "edition" },
      { prompt: "my own message", report: "reply" },
      { prompt: `${DOT_FOLLOW_UP_PREFIX}Juniper.`, report: "update" },
    ]),
    { edition: "edition", followUps: ["update"] },
  );
});
