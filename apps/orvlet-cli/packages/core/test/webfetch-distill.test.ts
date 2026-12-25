// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/webfetch-distill.test.ts
// WebFetch main-content distillation (specs/web-page-distiller.md) through the real converter.
import assert from "node:assert/strict";
import test from "node:test";
import { extractReadableContent } from "../src/tool/handlers/webfetch-content.ts";
import { distillHtml } from "../src/tool/handlers/webfetch-distill.ts";

const html = (body: string, title = "Tides of the North Sea") =>
  `<!doctype html><html><head><title>${title}</title><style>.x{}</style><script>track()</script></head><body>${body}</body></html>`;
const markdown = (page: string) => extractReadableContent(new TextEncoder().encode(page), "text/html; charset=utf-8");

const ARTICLE_TEXT = [
  "The North Sea has two high tides a day, and their height depends on the moon, the wind and the shape of the coast.",
  "In the Wadden Sea, the tidal range grows from about one meter in the west to more than three meters in the German Bight, which shapes the mudflats.",
  "Storm surges add to the tide when strong northwesterly winds push water into the southern basin, as they did in 1953 and 1962.",
];

test("a news page keeps the article and drops navigation, banners, sidebars, share bars and footers", () => {
  const page = html(`
    <header class="site-header"><a href="/">Home</a><a href="/world">World</a></header>
    <nav><ul><li><a href="/a">Politics</a></li><li><a href="/b">Sports</a></li></ul></nav>
    <div class="cookie-consent">We use cookies to improve your experience. Accept all cookies?</div>
    <div role="navigation"><a href="/x">Skip to content</a></div>
    <main>
      <article>
        <h1>Tides of the North Sea</h1>
        <div class="share-bar"><a href="/s1">Share on social media</a><a href="/s2">Email</a></div>
        ${ARTICLE_TEXT.map((text) => `<p>${text}</p>`).join("")}
        <p hidden>Hidden subscriber teaser text that must not appear.</p>
        <div aria-hidden="true">Decorative caption that must not appear.</div>
      </article>
      <aside class="sidebar"><h2>Most read</h2><a href="/1">Ten facts about whales</a></aside>
      <section class="related-articles"><a href="/r1">Related: Baltic storms</a><a href="/r2">Related: Dunes</a></section>
    </main>
    <footer>Copyright 2026 Example News. All rights reserved.</footer>`);
  const text = markdown(page);
  assert.match(text, /^# Tides of the North Sea/u);
  for (const sentence of ARTICLE_TEXT) assert.ok(text.includes(sentence), sentence);
  for (const boilerplate of ["Politics", "Accept all cookies", "Skip to content", "Share on social media", "Most read", "Related: Baltic", "Copyright 2026", "subscriber teaser", "Decorative caption", "track()"]) {
    assert.ok(!text.includes(boilerplate), boilerplate);
  }
  assert.equal(text.match(/Tides of the North Sea/gu)?.length, 1, "the title is not added twice");
});

test("a blog page without article or main keeps the best-scored post body", () => {
  const page = html(
    `
    <div id="top-menu"><a href="/1">Blog</a> <a href="/2">About</a> <a href="/3">Contact</a></div>
    <div class="layout">
      <div class="post-body">
        ${ARTICLE_TEXT.map((text) => `<p>${text}</p>`).join("")}
        <p>Sources: tide tables, national weather services, and coastal survey reports, collected over decades.</p>
      </div>
      <div class="widget-area"><p><a href="/t1">Tag cloud entry one with a long link text</a> <a href="/t2">Another tag link entry text</a></p></div>
    </div>
    <div class="footer-links"><a href="/p">Privacy</a> <a href="/t">Terms</a></div>`,
    "Blog: tides",
  );
  const result = distillHtml(page);
  assert.equal(result.distilled, true);
  const text = markdown(page);
  assert.match(text, /^# Blog: tides/u, "the page title is added when the content has no heading");
  assert.ok(text.includes(ARTICLE_TEXT[1]!));
  assert.ok(!text.includes("Tag cloud"));
  assert.ok(!text.includes("Contact"));
  assert.ok(!text.includes("Privacy"));
});

test("a short page is kept whole instead of being emptied", () => {
  const page = html("<h1>Status</h1><p>All systems operational.</p><ul><li>API: up</li><li>Web: up</li></ul>", "Status");
  const result = distillHtml(page);
  assert.equal(result.distilled, false);
  const text = markdown(page);
  assert.match(text, /# Status/u);
  assert.match(text, /All systems operational\./u);
  assert.match(text, /- API: up/u);
});

test("malformed markup with unclosed tags still distills", () => {
  const page = `<html><body><nav><a href="/">Home</a></nav><article><h1>Unclosed</h1><p>${ARTICLE_TEXT[0]}<p>${ARTICLE_TEXT[1]}<p>${ARTICLE_TEXT[2]}<div>trailing</body>`;
  const text = markdown(page);
  assert.match(text, /# Unclosed/u);
  for (const sentence of ARTICLE_TEXT) assert.ok(text.includes(sentence), sentence);
  assert.ok(!text.includes("Home"));
});
