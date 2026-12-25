// specs/quick-quote-toolbar.md, row 2675: pure surface and prompt rules.
// Run: pnpm exec tsx --test packages/shared/test/quick-quote.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_QUICK_QUOTE_SURFACES,
  QUICK_QUOTE_MAX_CHARS,
  buildQuickAskPrompt,
  buildQuickQuotePrompt,
  localeLanguageName,
  normalizeQuickQuoteSurfaces,
  normalizeQuickQuoteText,
  quickQuoteEnabledFor,
  quickQuoteSurfaceOf,
} from "../src/quick-quote.js";

function element(surface: string | null) {
  return {
    closest: () => (surface === null ? null : { getAttribute: () => surface }),
  };
}

test("stored surfaces are normalized to known ids, de-duplicated and ordered", () => {
  assert.deepEqual(normalizeQuickQuoteSurfaces(["artifacts", "files", "artifacts"]), ["files", "artifacts"]);
  assert.deepEqual(normalizeQuickQuoteSurfaces([]), []);
  assert.deepEqual(normalizeQuickQuoteSurfaces("nope"), [...DEFAULT_QUICK_QUOTE_SURFACES]);
  assert.deepEqual(normalizeQuickQuoteSurfaces(undefined), [...DEFAULT_QUICK_QUOTE_SURFACES]);
});

test("per-surface enablement defaults on", () => {
  assert.equal(quickQuoteEnabledFor(undefined, "files"), true);
  assert.equal(quickQuoteEnabledFor(["conversation"], "files"), false);
  assert.equal(DEFAULT_QUICK_QUOTE_SURFACES.length, 3);
});

test("both selection endpoints must be inside the same known surface", () => {
  assert.equal(quickQuoteSurfaceOf(element("files"), element("files")), "files");
  assert.equal(quickQuoteSurfaceOf(element("files"), element("conversation")), null);
  assert.equal(quickQuoteSurfaceOf(element("files"), element(null)), null);
  assert.equal(quickQuoteSurfaceOf(element("unknown"), element("unknown")), null);
});

test("selection text is trimmed, bounded and never empty", () => {
  assert.equal(normalizeQuickQuoteText("  hello \n"), "hello");
  assert.equal(normalizeQuickQuoteText(" \n\t "), null);
  assert.equal(normalizeQuickQuoteText(undefined), null);
  assert.equal(normalizeQuickQuoteText("x".repeat(QUICK_QUOTE_MAX_CHARS)), "x".repeat(QUICK_QUOTE_MAX_CHARS));
  assert.equal(normalizeQuickQuoteText("x".repeat(QUICK_QUOTE_MAX_CHARS + 1)), null);
});

test("translate names the language and quotes every line; ask explains the text", () => {
  const prompt = buildQuickQuotePrompt("one\ntwo", "German");
  assert.match(prompt, /^Translate the following text into German\./u);
  assert.match(prompt, /> one\n> two$/u);
  const ask = buildQuickAskPrompt("one");
  assert.match(ask, /^Explain the following text/u);
  assert.match(ask, /> one$/u);
  assert.equal(localeLanguageName("de-DE"), "German");
  assert.equal(localeLanguageName("en-US"), "English");
});
