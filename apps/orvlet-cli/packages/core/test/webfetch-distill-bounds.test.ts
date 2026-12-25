// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/webfetch-distill-bounds.test.ts
// Bounds of the WebFetch distiller (specs/web-page-distiller.md, "Bounds"): pathological pages from
// the independent review finish in bounded time, never overflow the stack, and fall back to the
// whole-page conversion when the distiller's budget is exceeded.
import assert from "node:assert/strict";
import test from "node:test";
import { extractReadableContent } from "../src/tool/handlers/webfetch-content.ts";
import { DistillBudgetError, distillHtml, stripHiddenMarkup } from "../src/tool/handlers/webfetch-distill.ts";

const markdown = (page: string) => extractReadableContent(new TextEncoder().encode(page), "text/html");

function timed<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
}

test("5,000 nested divs do not overflow the stack; the page is converted whole", () => {
  const page = `${"<div>".repeat(5_000)}deep text${"</div>".repeat(5_000)}`;
  assert.throws(() => distillHtml(page), DistillBudgetError);
  const { value, ms } = timed(() => markdown(page));
  assert.match(value, /deep text/u);
  assert.ok(ms < 2_000, `${ms} ms`);
});

test("1,500 nested list items with 2 MB of text finish within the budget", () => {
  const page = `<ul>${"<li>item text here, with commas, and more words".repeat(1_500)}${"x ".repeat(1_000_000)}`;
  const { ms } = timed(() => markdown(page));
  assert.ok(ms < 5_000, `${ms} ms`);
});

test("unclosed script and comment openings are removed in linear time", () => {
  const page = `${"<script>".repeat(50_000)}<p>after</p>${"<!--".repeat(50_000)}`;
  const { value, ms } = timed(() => stripHiddenMarkup(page));
  assert.ok(ms < 1_000, `${ms} ms`);
  assert.ok(value.includes("<p>after</p>"));
  assert.equal(stripHiddenMarkup("a<!-- x -->b<SCRIPT src=x>y</script >c<style>z</STYLE>d"), "abcd");
});

test("many unclosed tags and a tiny time budget stay bounded", () => {
  const page = `<p>${"<a ".repeat(200_000)}`;
  const { ms } = timed(() => {
    try {
      distillHtml(page);
    } catch (error) {
      assert.ok(error instanceof DistillBudgetError);
    }
  });
  assert.ok(ms < 2_000, `${ms} ms`);
  assert.throws(() => distillHtml(`<div>${"<p>word, word</p>".repeat(100_000)}</div>`, 0), DistillBudgetError);
});
