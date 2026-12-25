// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// WS-1C (specs/visual-replies.md): unit tests for viewport-height / root 100% CSS guards, image
// magic-byte verification, console formatting & surrogate-safe clipping, and theme CSS injection.
import assert from "node:assert/strict";
import test from "node:test";
import {
  clampVisualReplyHeight,
  clampVisualReplyPreviewWidth,
  clipVisualReplyConsoleText,
  defaultVisualReplyTheme,
  findViewportHeightViolation,
  formatVisualReplyConsoleMessages,
  injectVisualReplyThemeHead,
  isHtmlDocumentStart,
  isValidImageBytes,
  sanitizeVisualReplyThemeCss,
} from "../src/visual-replies.js";

test("findViewportHeightViolation rejects vh/svh/lvh/dvh units in styles and inline attributes", () => {
  for (const unit of ["100vh", "50svh", "75.5dvh", ".5lvh"]) {
    const fromStyle = findViewportHeightViolation(`<style>.hero { min-height: ${unit}; }</style><div>hi</div>`);
    assert.equal(fromStyle?.kind, "viewport-unit", `expected rejection for ${unit}`);
    const fromInline = findViewportHeightViolation(`<div style="height: ${unit}">hi</div>`);
    assert.equal(fromInline?.kind, "viewport-unit", `expected inline rejection for ${unit}`);
  }
});

test("findViewportHeightViolation rejects height:100% and min-height:100% on html, body, and :root", () => {
  const cases = [
    "<style>html { height: 100%; }</style>",
    "<style>body { min-height: 100% !important; }</style>",
    "<style>html, body { height: 100.0%; }</style>",
    "<style>:root { height: 100%; }</style>",
    '<body style="height: 100%"><div>hi</div></body>',
    "<html style='min-height:100%'><body>hi</body></html>",
  ];
  for (const html of cases) {
    const violation = findViewportHeightViolation(html);
    assert.equal(violation?.kind, "root-percent-height", `expected root 100% rejection for ${html}`);
  }
});

test("findViewportHeightViolation allows inner element height:100%, comments, and base64 image data", () => {
  const safeHtml = [
    "<!doctype html><html><head><style>",
    "/* 100vh html { height: 100%; } */",
    ".chart { height: 100%; min-height: 240px; }",
    "body .panel { height: 100%; }",
    "</style></head>",
    '<body><!-- <div style="height: 100vh"></div> -->',
    '<div class="panel" style="height: 100%"><img src="data:image/png;base64,abc100vhXYZ"></div>',
    "</body></html>",
  ].join("\n");
  assert.equal(findViewportHeightViolation(safeHtml), null);
});

test("isValidImageBytes verifies PNG, JPEG, GIF, WebP and SVG magic headers and rejects renamed text files", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const gif = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
  const webp = Buffer.from("RIFF\x12\x00\x00\x00WEBP", "latin1");
  const svg = Buffer.from('<?xml version="1.0"?><!-- comment --><svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
  const fakePng = Buffer.from("SECRET_API_KEY=12345", "utf8");
  const fakeSvg = Buffer.from("<html><body>not svg</body></html>", "utf8");

  assert.equal(isValidImageBytes(png, ".png"), true);
  assert.equal(isValidImageBytes(jpg, "jpg"), true);
  assert.equal(isValidImageBytes(gif, ".gif"), true);
  assert.equal(isValidImageBytes(webp, ".webp"), true);
  assert.equal(isValidImageBytes(svg, ".svg"), true);
  assert.equal(isValidImageBytes(fakePng, ".png"), false);
  assert.equal(isValidImageBytes(fakeSvg, ".svg"), false);
  assert.equal(isValidImageBytes(new Uint8Array(), ".png"), false);
});

test("formatVisualReplyConsoleMessages maps levels, strips sandbox URL, caps at 20, and preserves emoji surrogate pairs", () => {
  const raw = Array.from({ length: 23 }, (_, index) => ({
    level: index === 0 ? 3 : index === 1 ? "warn" : index === 2 ? 1 : 0,
    text: `http://sandbox.invalid/doc.html msg #${index}`,
  }));
  const formatted = formatVisualReplyConsoleMessages(raw, { stripUrlPrefix: "http://sandbox.invalid/doc.html" });
  assert.equal(formatted.length, 21);
  assert.deepEqual(formatted[0], { level: "error", text: "page.html msg #0" });
  assert.deepEqual(formatted[1], { level: "warning", text: "page.html msg #1" });
  assert.deepEqual(formatted[2], { level: "info", text: "page.html msg #2" });
  assert.deepEqual(formatted[3], { level: "log", text: "page.html msg #3" });
  assert.deepEqual(formatted[20], { level: "warning", text: "3 more console messages omitted." });

  const withEmojiAtBoundary = `${"a".repeat(499)}🔥tail`;
  const clipped = clipVisualReplyConsoleText(withEmojiAtBoundary, 500);
  assert.equal(clipped, `${"a".repeat(499)}…`);
  assert.equal(clipped.codePointAt(498), "a".codePointAt(0));
});

test("injectVisualReplyThemeHead injects Orvlet theme tokens once and sanitizes values", () => {
  const dark = defaultVisualReplyTheme("dark");
  const themed = injectVisualReplyThemeHead("<!doctype html><html><head><style>body{color:red}</style></head><body>ok</body></html>", dark);
  assert.ok(themed.includes('id="orvlet-visual-reply-theme"'));
  for (const token of ["--background", "--foreground", "--card", "--border", "--primary", "--chart-1", "--chart-6", "--radius", "--font-sans", "--font-mono"]) {
    assert.ok(themed.includes(`${token}:`), `expected theme token ${token}`);
  }
  assert.ok(themed.indexOf('id="orvlet-visual-reply-theme"') < themed.indexOf("body{color:red}"));
  assert.equal(injectVisualReplyThemeHead(themed, dark), themed);

  const sanitized = sanitizeVisualReplyThemeCss({
    appearance: "light",
    variables: { "--primary": "#123456;}</style><script>", "bad-key": "ignored" },
  });
  assert.ok(!sanitized.includes("<script>"));
  assert.ok(!sanitized.includes("bad-key"));
  assert.equal(isHtmlDocumentStart("  <!-- comment -->\n<!DOCTYPE html><html></html>"), true);
  assert.equal(isHtmlDocumentStart("SECRET=1"), false);
  assert.equal(clampVisualReplyHeight(10), 80);
  assert.equal(clampVisualReplyHeight(99999), 20_000);
  assert.equal(clampVisualReplyPreviewWidth(100), 240);
  assert.equal(clampVisualReplyPreviewWidth(5000), 1600);
});
