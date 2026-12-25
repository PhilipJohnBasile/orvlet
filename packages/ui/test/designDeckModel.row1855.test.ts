// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designDeckModel.row1855.test.ts
// Row 1855 (specs/design-canvas.md, "Slide deck tools"): slide titles and announcements, the
// thumbnail list's keys, and per-slide review comments.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ReviewComment } from "@orvlet/shared";
import { splitSlideDeck } from "@orvlet/shared/design-canvas";
import { presentationKeyForEvent } from "../src/design-canvas/designCanvasModel.js";
import { slideAnnouncement, slideCommentQuote, slideCommentsFor, slideTitle, thumbnailKey } from "../src/design-canvas/designDeckModel.js";

const DECK = [
  "# Launch plan\n\nWe ship **Orvlet** next week.",
  "Intro text only\n\n- one\n- two",
  "```md\n# not a title\n```\n\n## Costs & risks\n\n| a | b |",
  "![chart](x.png)\n",
  "- first bullet is the title\n- second",
].join("\n\n---\n\n");

test("a slide's title is its first heading, else its first text, else its number", () => {
  const slides = splitSlideDeck(DECK);
  assert.equal(slides.length, 5);
  assert.deepEqual(slides.map((slide, index) => slideTitle(slide, index)), [
    "Launch plan",
    "Intro text only",
    "Costs & risks",
    "chart",
    "first bullet is the title",
  ]);
  assert.equal(slideTitle("   \n", 6), "Slide 7");
});

test("presenting announces the slide number and title", () => {
  const slides = splitSlideDeck(DECK);
  assert.equal(slideAnnouncement(0, 5, slides[0]!), "Slide 1 of 5: Launch plan");
  assert.equal(slideAnnouncement(2, 5, slides[2]!), "Slide 3 of 5: Costs & risks");
  assert.equal(slideAnnouncement(1, 3, ""), "Slide 2 of 3");
});

test("arrow keys and Space advance, Escape ends, and modified keys are left to the app", () => {
  assert.equal(presentationKeyForEvent({ key: "ArrowRight" }, 0, 5), 1);
  assert.equal(presentationKeyForEvent({ key: " " }, 3, 5), 4);
  assert.equal(presentationKeyForEvent({ key: " " }, 4, 5), 4);
  assert.equal(presentationKeyForEvent({ key: "ArrowLeft" }, 0, 5), 0);
  assert.equal(presentationKeyForEvent({ key: "Escape" }, 2, 5), "exit");
  assert.equal(presentationKeyForEvent({ key: "ArrowRight", metaKey: true }, 0, 5), null);
});

test("the thumbnail list moves with the arrow keys and jumps with Home and End", () => {
  assert.equal(thumbnailKey("ArrowDown", 0, 5), 1);
  assert.equal(thumbnailKey("ArrowUp", 0, 5), 0);
  assert.equal(thumbnailKey("ArrowRight", 4, 5), 4);
  assert.equal(thumbnailKey("Home", 3, 5), 0);
  assert.equal(thumbnailKey("End", 1, 5), 4);
  assert.equal(thumbnailKey("x", 1, 5), null);
});

const comment = (id: string, path: string, quote: string, status: "open" | "resolved" = "open"): ReviewComment => ({
  id,
  anchor: { kind: "artifact", path, quote },
  body: `body ${id}`,
  status,
  createdAt: 1,
  updatedAt: 1,
});

test("a slide comment is stored with the slide number and title and found again per slide", () => {
  const slides = splitSlideDeck(DECK);
  const quote = slideCommentQuote(2, slides[2]!);
  assert.match(quote, /^Slide 3: Costs & risks\n/u);
  assert.ok(quote.length < 400);
  const all = [
    comment("a", "/p/design/deck-1.slides.md", quote),
    comment("b", "/p/design/deck-1.slides.md", slideCommentQuote(0, slides[0]!), "resolved"),
    comment("c", "/p/design/deck-2.slides.md", quote),
    { ...comment("d", "/p/design/deck-1.slides.md", ""), anchor: { kind: "plan" as const, toolCallId: "t", quote } },
  ];
  assert.deepEqual(slideCommentsFor(all, "/p/design/deck-1.slides.md", 2).map((entry) => entry.id), ["a"]);
  assert.deepEqual(slideCommentsFor(all, "/p/design/deck-1.slides.md", 0).map((entry) => entry.id), ["b"]);
  assert.deepEqual(slideCommentsFor(all, "/p/design/deck-2.slides.md", 2).map((entry) => entry.id), ["c"]);
  assert.deepEqual(slideCommentsFor(all, "/p/design/deck-1.slides.md", 4), []);
});

test("the deck shows a thumbnail list, the overview, per-slide comments and Present from a slide", () => {
  const deck = readFileSync(new URL("../src/design-canvas/DesignSlideDeck.tsx", import.meta.url), "utf8");
  for (const id of ["design-deck-thumbnails", "design-deck-overview", "design-deck-present-from", "design-deck-comment-"]) assert.ok(deck.includes(id), id);
  assert.match(deck, /comments\.add\(\s*\{ kind: "artifact", path: artifact\.path, quote: slideCommentQuote\(index, slide\)/);
  const presentation = readFileSync(new URL("../src/design-canvas/DesignPresentation.tsx", import.meta.url), "utf8");
  assert.match(presentation, /role="status" aria-live="polite" data-testid="design-presentation-announcement"/);
  assert.match(presentation, /slideAnnouncement\(index, count/);
  const view = readFileSync(new URL("../src/design-canvas/DesignCanvasView.tsx", import.meta.url), "utf8");
  assert.match(view, /startIndex=\{presenting\.startIndex\}/);
});
