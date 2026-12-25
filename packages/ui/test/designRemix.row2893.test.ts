// Remix through chat (specs/design-mode.md, row 2893): the request carries the tokens, the reply's
// fenced JSON becomes token changes and unsafe values are refused. Run with:
// cd packages/ui && pnpm exec tsx --test test/designRemix.row2893.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildDesignRemixRequest, parseDesignRemix } from "../src/design-canvas/designRemix.js";

test("the remix request names the system, includes every token and asks for one JSON block", () => {
  const request = buildDesignRemixRequest({
    systemName: "Copper Studio",
    systemId: "copper-studio",
    version: "1.0.0",
    tokens: { "color-accent": "#2244cc", "radius-button": "10px" },
    request: "warmer accent, less rounded",
  });
  assert.match(request, /Copper Studio/u);
  assert.match(request, /copper-studio@1\.0\.0/u);
  assert.match(request, /"color-accent": "#2244cc"/u);
  assert.match(request, /warmer accent, less rounded/u);
  assert.match(request, /one fenced ```json block/u);
  assert.match(request, /WCAG AA/u);
});

test("the last fenced JSON object wins and every change must be a safe, named token", () => {
  const parsed = parseDesignRemix('Sure.\n```json\n{"changes":{"color-accent":"#ff7a00","radius-button":"2px"},"summary":"Warmer and flatter."}\n```');
  assert.deepEqual(parsed, { changes: { "color-accent": "#ff7a00", "radius-button": "2px" }, summary: "Warmer and flatter." });
  assert.equal(parseDesignRemix("no json here"), null);
  assert.equal(parseDesignRemix('```json\n{"summary":"nothing"}\n```'), null);
  const unsafe = parseDesignRemix('```json\n{"changes":{"color-accent":"url(https://x.test/a.png)","Bad Name":"#fff","radius-button":"4px"}}\n```');
  assert.deepEqual(unsafe, { changes: { "radius-button": "4px" }, summary: "" });
  const later = parseDesignRemix('```json\n{"changes":{"color-accent":"#111111"}}\n```\n```json\n{"changes":{"color-accent":"#222222"},"summary":"second"}\n```');
  assert.deepEqual(later, { changes: { "color-accent": "#222222" }, summary: "second" });
});
