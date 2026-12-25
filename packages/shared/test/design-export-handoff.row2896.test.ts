import assert from "node:assert/strict";
import test from "node:test";
import { toStandaloneHtml } from "../src/design-export-html.ts";
import { buildDesignHandoff } from "../src/design-handoff.ts";

const ok = '<!doctype html><title>Home</title><style>h1{background:url(data:image/png;base64,AA)}</style><body><h1 id="hero">Hi</h1><a href="https://example.com">x</a></body>';

test("a self-contained page passes unchanged and anchors are allowed", () => {
  const r = toStandaloneHtml(ok);
  assert.equal(r.ok, true);
  assert.equal(r.html, ok);
});

test("remote resources are reported", () => {
  for (const bad of [
    '<img src="https://x.test/a.png">',
    '<script src="//cdn.test/a.js"></script>',
    '<link rel="stylesheet" href="https://x.test/a.css">',
    '<style>@import url("https://x.test/a.css");</style>',
    '<div style="background:url(http://x.test/a.png)"></div>',
    "<style>a{background:url('https://x.test/a.png')}</style>",
  ]) assert.equal(toStandaloneHtml(bad).ok, false, bad);
});

test("handoff lists screens, ids, tokens and intent", () => {
  const src = `<title>Home</title><!-- orvlet-design-system:begin --><style>:root{--ds-accent:#f00}</style><!-- orvlet-design-system:end --><h1 id="hero">Hi</h1>`;
  const msg = buildDesignHandoff({ designs: [{ path: "design/prototype-1.html", source: src }], intent: "Keep the hero big." });
  assert.match(msg, /Home \(design\/prototype-1\.html\)/u);
  assert.match(msg, /#hero <h1> "Hi"/u);
  assert.match(msg, /--ds-accent:#f00/u);
  assert.match(msg, /Do not hard-code/u);
  assert.match(msg, /Keep the hero big\./u);
});

test("handoff without tokens says so and caps the source", () => {
  const msg = buildDesignHandoff({ designs: [{ path: "a.html", source: "x".repeat(30_000) }], intent: "" });
  assert.match(msg, /no design system/u);
  assert.match(msg, /truncated/u);
});
