// Run with: cd packages/ui && pnpm exec tsx --test test/terminalFontReady.row2091.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { TERMINAL_FONT_PROBE_TEXT, waitForTerminalFonts } from "../src/terminal/terminalFontReady.js";

test("resolves true once the fonts load and probes a wide glyph", async () => {
  const calls: Array<[string, string | undefined]> = [];
  const fonts = { load: async (font: string, text?: string) => void calls.push([font, text]), ready: Promise.resolve() };
  assert.equal(await waitForTerminalFonts(fonts, 13, "Mono", 100), true);
  assert.deepEqual(calls, [["13px Mono", TERMINAL_FONT_PROBE_TEXT]]);
  assert.ok(/[^\u0000-\u00ff]/u.test(TERMINAL_FONT_PROBE_TEXT));
});

test("is bounded: a font that never loads resolves false after the timeout", async () => {
  const fonts = { load: () => new Promise<never>(() => {}), ready: new Promise<never>(() => {}) };
  const started = Date.now();
  assert.equal(await waitForTerminalFonts(fonts, 13, "Mono", 30), false);
  assert.ok(Date.now() - started < 500);
});

test("a failing font load resolves false and never rejects; no font set resolves true", async () => {
  const fonts = { load: () => Promise.reject(new Error("net")), ready: Promise.resolve() };
  assert.equal(await waitForTerminalFonts(fonts, 13, "Mono", 100), false);
  assert.equal(await waitForTerminalFonts(undefined, 13, "Mono", 100), true);
});
