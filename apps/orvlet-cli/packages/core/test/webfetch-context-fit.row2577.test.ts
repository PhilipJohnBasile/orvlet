// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/webfetch-context-fit.row2577.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { webFetchCharBudget, webFetchDroppedNote } from "../src/tool/handlers/webfetch-context-fit.ts";
import { truncateContentForModel } from "../src/tool/handlers/webfetch-content.ts";
import { processFetchedContent } from "../src/tool/handlers/webfetch-processing.ts";

test("budget shrinks with usage and stays within floor and ceiling", () => {
  assert.equal(webFetchCharBudget(undefined, 5), 100_000);
  assert.equal(webFetchCharBudget(1_000_000, 0), 100_000);
  assert.equal(webFetchCharBudget(32_000, 0), 64_000);
  assert.equal(webFetchCharBudget(32_000, 24_000), 16_000);
  assert.equal(webFetchCharBudget(32_000, 31_900), 2_000);
  assert.equal(webFetchCharBudget(32_000, 99_000), 2_000);
});

test("truncation reports kept and dropped characters", () => {
  const page = "a".repeat(10_000);
  const cut = truncateContentForModel(page, 4_000);
  assert.equal(cut.truncated, true);
  assert.equal(cut.keptChars + cut.droppedChars, 10_000);
  assert.equal(truncateContentForModel("short", 4_000).truncated, false);
  assert.match(webFetchDroppedNote(8_000, 2_000), /dropped 8000 characters \(about 2000 tokens\)/u);
});

test("directly returned markdown is cut to the remaining window with a visible note", async () => {
  const content = "word ".repeat(10_000);
  const context = {
    model: { properties: { contextWindow: 8_000 } },
    contextUsagePort: { usedTokens: () => 4_000 },
  } as never;
  const fetched = { content, contentType: "text/markdown", finalUrl: "https://x.test/" } as never;
  const out = await processFetchedContent({ url: "https://x.test/", prompt: "p" }, fetched, context, { preapprovedUrl: true });
  assert.equal(out.truncated, true);
  assert.match(out.result, /\[WebFetch note: kept the first \d+ characters .* dropped \d+ characters/u);
  assert.ok(out.result.length < 9_000);
});
