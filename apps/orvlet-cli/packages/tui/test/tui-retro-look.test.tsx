// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-retro-look.test.tsx
// Refresh snapshots: ORVLET_UPDATE_SNAPSHOTS=1 pnpm exec tsx --test <this file>
// specs/tui-retro-look.md: colour depth and look resolution, VGA-only 16-colour palettes, terminal
// default colours under NO_COLOR, contrast, the splash banner, frames and status bar at 80x24 and
// 120x40 (real OpenTUI test renderer), narrow/resize fallbacks, /look applying live, startup cost.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { RGBA } from "@mbears/opentui-core";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import {
  buildTuiBanner,
  RETRO_FULL_BANNER_WIDTH,
  tuiBannerText,
  tuiBannerVariant,
} from "../src/app-retro-banner.ts";
import { displayWidth } from "../src/app-terminal-width.ts";
import {
  activeTuiLook,
  activeTuiLookChrome,
  contrastRatio,
  RETRO90_TUI_THEME,
  RETRO_DARK_16_TUI_THEME,
  RETRO_LIGHT_16_TUI_THEME,
  RETRO_LIGHT_TUI_THEME,
  RETRO_SPINNER_FRAMES,
  resolveTuiColorDepth,
  resolveTuiLook,
  setActiveTuiColorDepth,
  setActiveTuiLook,
  tuiLookChrome,
  tuiLookTokens,
  tuiProgressBar,
  tuiSpinnerFrames,
  VGA_COLORS,
  type TuiColorDepth,
} from "../src/theme/index.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

const SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tui-look");
const UPDATE = process.env.ORVLET_UPDATE_SNAPSHOTS === "1";

function matchSnapshot(name: string, frame: string): void {
  const path = join(SNAPSHOT_DIR, `${name}.txt`);
  const normalized = `${frame.split("\n").map((line) => line.trimEnd()).join("\n").trimEnd()}\n`;
  if (UPDATE) {
    mkdirSync(SNAPSHOT_DIR, { recursive: true });
    writeFileSync(path, normalized);
    return;
  }
  assert.equal(normalized, readFileSync(path, "utf8"), `snapshot ${name} (refresh with ORVLET_UPDATE_SNAPSHOTS=1)`);
}

const isAscii = (text: string) => [...text].every((char) => char.charCodeAt(0) < 128);

test("colour depth follows NO_COLOR, --no-color, TERM, COLORTERM and ORVLET_TUI_COLORS in order", () => {
  const cases: [Parameters<typeof resolveTuiColorDepth>[0], boolean, TuiColorDepth][] = [
    [{ TERM: "xterm-256color", COLORTERM: "truecolor" }, false, "truecolor"],
    [{ TERM: "xterm-256color", COLORTERM: "24bit" }, false, "truecolor"],
    [{ TERM: "xterm-256color" }, false, "256"],
    [{ TERM: "screen-256color" }, false, "256"],
    [{ TERM: "xterm" }, false, "16"],
    [{ TERM: "linux" }, false, "16"],
    [{}, false, "16"],
    [undefined, false, "16"],
    [{ TERM: "dumb", COLORTERM: "truecolor" }, false, "none"],
    [{ TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1" }, false, "none"],
    [{ TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "" }, false, "truecolor"],
    [{ TERM: "xterm-256color", COLORTERM: "truecolor" }, true, "none"],
    [{ TERM: "xterm", ORVLET_TUI_COLORS: "256" }, false, "256"],
    [{ TERM: "xterm-256color", COLORTERM: "truecolor", ORVLET_TUI_COLORS: "16" }, false, "16"],
    [{ TERM: "xterm-256color", ORVLET_TUI_COLORS: "bogus" }, false, "256"],
    [{ TERM: "xterm-256color", ORVLET_TUI_COLORS: "truecolor", NO_COLOR: "1" }, false, "none"],
  ];
  for (const [env, flag, expected] of cases) {
    assert.equal(resolveTuiColorDepth(env, flag), expected, JSON.stringify({ env, flag }));
  }
});

test("look resolution: plain is ASCII without colour, none keeps glyphs, classic+retro90 draws retro", () => {
  assert.deepEqual(resolveTuiLook({ look: "retro", depth: "truecolor", mode: "dark" }), {
    look: "retro", depth: "truecolor", mode: "dark", colored: true, ascii: false, scanlines: true,
  });
  assert.equal(resolveTuiLook({ look: "retro", depth: "256", mode: "dark" }).scanlines, false);
  assert.equal(resolveTuiLook({ look: "retro", depth: "none", mode: "dark" }).colored, false);
  assert.equal(resolveTuiLook({ look: "retro", depth: "none", mode: "dark" }).ascii, false);
  const plain = resolveTuiLook({ look: "plain", depth: "truecolor", mode: "light" });
  assert.equal(plain.colored, false);
  assert.equal(plain.ascii, true);
  assert.equal(resolveTuiLook({ look: "classic", depth: "truecolor", mode: "dark", retro90SyntaxTheme: true }).look, "retro");
  assert.equal(resolveTuiLook({ look: "plain", depth: "truecolor", mode: "dark", retro90SyntaxTheme: true }).look, "plain");
});

const colorValues = (record: object) =>
  Object.entries(record).flatMap(([key, value]) =>
    key === "mode" || key === "thinkingOpacity" ? [] : Array.isArray(value) ? value : [value],
  );

test("16-colour palettes use only the sixteen VGA colours, with no gradient", () => {
  for (const mode of ["dark", "light"] as const) {
    const resolved = resolveTuiLook({ look: "retro", depth: "16", mode });
    const values = [...colorValues(tuiLookTokens(resolved)), ...colorValues(tuiLookChrome(resolved))];
    for (const value of values) {
      assert.equal(typeof value, "string");
      assert.ok(VGA_COLORS.includes((value as string).toLowerCase()), `${mode}: ${String(value)} is a VGA colour`);
    }
  }
  assert.equal(tuiLookTokens(resolveTuiLook({ look: "retro", depth: "16", mode: "dark" })), RETRO_DARK_16_TUI_THEME);
  assert.equal(tuiLookTokens(resolveTuiLook({ look: "retro", depth: "16", mode: "light" })), RETRO_LIGHT_16_TUI_THEME);
});

test("NO_COLOR and the plain look use only the terminal's default colours", () => {
  for (const resolved of [
    resolveTuiLook({ look: "retro", depth: "none", mode: "dark" }),
    resolveTuiLook({ look: "classic", depth: "none", mode: "light" }),
    resolveTuiLook({ look: "plain", depth: "truecolor", mode: "dark" }),
  ]) {
    for (const value of [...colorValues(tuiLookTokens(resolved)), ...colorValues(tuiLookChrome(resolved))]) {
      assert.equal((value as RGBA).intent, "default", `${resolved.look}/${resolved.depth}`);
    }
  }
});

test("retro body text meets WCAG AA contrast in light and dark, truecolor and 16 colours", () => {
  const themes = [
    { name: "dark", tokens: RETRO90_TUI_THEME, look: resolveTuiLook({ look: "retro", depth: "truecolor", mode: "dark" }) },
    { name: "light", tokens: RETRO_LIGHT_TUI_THEME, look: resolveTuiLook({ look: "retro", depth: "truecolor", mode: "light" }) },
    { name: "dark16", tokens: RETRO_DARK_16_TUI_THEME, look: resolveTuiLook({ look: "retro", depth: "16", mode: "dark" }) },
    { name: "light16", tokens: RETRO_LIGHT_16_TUI_THEME, look: resolveTuiLook({ look: "retro", depth: "16", mode: "light" }) },
  ];
  for (const { name, tokens, look } of themes) {
    const chrome = tuiLookChrome(look);
    const pairs: [string, unknown, unknown][] = [
      ["text/background", tokens.text, tokens.background],
      ["textMuted/background", tokens.textMuted, tokens.background],
      ["text/panel", tokens.text, tokens.backgroundPanel],
      ["text/userMessage", tokens.text, tokens.backgroundMessageUser],
      ["markdownText/background", tokens.markdownText, tokens.background],
      ["status text", chrome.statusBarText, chrome.statusBarBackground],
      ["status accent", chrome.statusBarAccent, chrome.statusBarBackground],
      ["status warning", chrome.statusBarWarning, chrome.statusBarBackground],
      ["status muted", chrome.statusBarMuted, chrome.statusBarBackground],
    ];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg as string, bg as string);
      assert.ok(ratio >= 4.5, `${name} ${label}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("banner variants: full, compact and none by size; every line fits; plain is ASCII", () => {
  const retro = resolveTuiLook({ look: "retro", depth: "truecolor", mode: "dark" });
  const plain = resolveTuiLook({ look: "plain", depth: "truecolor", mode: "dark" });
  assert.equal(tuiBannerVariant({ look: retro, width: 120, height: 40 }), "full");
  assert.equal(tuiBannerVariant({ look: retro, width: 80, height: 24 }), "full");
  assert.equal(tuiBannerVariant({ look: retro, width: RETRO_FULL_BANNER_WIDTH - 1, height: 40 }), "compact");
  assert.equal(tuiBannerVariant({ look: retro, width: 80, height: 12 }), "compact");
  assert.equal(tuiBannerVariant({ look: retro, width: 19, height: 40 }), "none");
  for (const look of [retro, plain]) {
    for (const width of [19, 20, 40, 56, 80, 120]) {
      const lines = buildTuiBanner({ look, chrome: tuiLookChrome(look), width, height: 40 });
      for (const line of tuiBannerText(lines).split("\n").filter(Boolean)) {
        assert.ok(displayWidth(line) <= width, `${look.look} ${width}: "${line}" fits`);
      }
    }
  }
  const plainText = tuiBannerText(buildTuiBanner({ look: plain, chrome: tuiLookChrome(plain), width: 80, height: 24 }));
  assert.ok(isAscii(plainText), "plain banner is ASCII");
  const full = tuiBannerText(buildTuiBanner({ look: retro, chrome: tuiLookChrome(retro), width: 80, height: 24 }));
  assert.ok(full.includes("WELCOME TO ORVLET") && full.includes("LOCAL-FIRST AI WORKBENCH"));
  assert.ok(full.includes("╔") && full.includes("╝") && full.includes("░▒▓█▓▒░"));
  // Truecolor: a vertical gradient (six distinct logo row colours); 16 colours: two.
  const rowColours = (depth: TuiColorDepth) => {
    const look = resolveTuiLook({ look: "retro", depth, mode: "dark" });
    return new Set(buildTuiBanner({ look, chrome: tuiLookChrome(look) }).slice(1, 7).map((line) => line[1]?.fg));
  };
  assert.equal(rowColours("truecolor").size, 6);
  assert.equal(rowColours("16").size, 2);
});

test("spinner and progress bar per look", () => {
  const retro = resolveTuiLook({ look: "retro", depth: "truecolor", mode: "dark" });
  const plain = resolveTuiLook({ look: "plain", depth: "truecolor", mode: "dark" });
  const classic = resolveTuiLook({ look: "classic", depth: "truecolor", mode: "dark" });
  assert.equal(tuiSpinnerFrames(retro), RETRO_SPINNER_FRAMES);
  assert.ok(RETRO_SPINNER_FRAMES.length >= 8);
  assert.equal(new Set(RETRO_SPINNER_FRAMES.map((frame) => displayWidth(frame))).size, 1, "constant width");
  assert.equal(new Set(RETRO_SPINNER_FRAMES).size, RETRO_SPINNER_FRAMES.length, "distinct frames");
  assert.ok(tuiSpinnerFrames(plain).every(isAscii));
  assert.equal(tuiSpinnerFrames(classic)[0], "⠋");
  assert.equal(tuiProgressBar(retro, 0.61), "▕██████░░░░▏ 61%");
  assert.equal(tuiProgressBar(plain, 0.61), "[######----] 61%");
  assert.equal(tuiProgressBar(plain, 2), "[##########] 100%");
  assert.equal(tuiProgressBar(classic, 0.61), undefined);
});

test("startup cost: resolving the look and building the banner stays well under 2 ms", () => {
  const env = { TERM: "xterm-256color", COLORTERM: "truecolor" };
  const run = () => {
    const look = resolveTuiLook({ look: "retro", depth: resolveTuiColorDepth(env), mode: "dark" });
    tuiLookTokens(look);
    return buildTuiBanner({ look, chrome: tuiLookChrome(look), width: 120, height: 40 });
  };
  for (let index = 0; index < 50; index += 1) run();
  const samples: number[] = [];
  for (let index = 0; index < 200; index += 1) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)] ?? Number.POSITIVE_INFINITY;
  assert.ok(median < 2, `median ${median.toFixed(4)} ms`);
});

// ── Real OpenTUI rendering of the production app ─────────────────────────────────────────────────

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

async function renderApp(input: {
  width: number;
  height: number;
  look?: TuiOptions["look"];
  noColor?: boolean;
  terminalEnv?: TuiOptions["terminalEnv"];
  submitPrompt?: TuiOptions["submitPrompt"];
}) {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: input.noColor ?? false,
    ...(input.look ? { look: input.look } : {}),
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    theme: "dark",
    initialMode: "build",
    initialModel: "fixture/model-a",
    initialThoughtLevel: "medium",
    workspaceDirectory: "/fixture/workspace",
    version: "0.0.0-fixture",
    preferences: { notifications: { method: "off", when: "always" } },
    terminalEnv: input.terminalEnv ?? { TERM: "xterm-256color", COLORTERM: "truecolor" },
    submitPrompt: input.submitPrompt ?? (async () => ({ response: "Fixture result." })),
  };
  const setup = await testRender(
    React.createElement(TuiApp, { options, onExit: () => undefined, copySelection: async () => ({ kind: "empty" as const }), hasCopyableSelection: () => false }),
    { width: input.width, height: input.height },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await settle();
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  return { setup, frameWhere, destroy: () => setup.renderer.destroy() };
}

const SIZES = [
  { width: 80, height: 24 },
  { width: 120, height: 40 },
] as const;

for (const size of SIZES) {
  const tag = `${size.width}x${size.height}`;

  test(`retro (truecolor) at ${tag}: banner, double frame, blue status bar`, async () => {
    const app = await renderApp({ ...size });
    try {
      const frame = await app.frameWhere((text) => text.includes("LOCAL-FIRST AI WORKBENCH") && text.includes("╡ Build ╞"));
      matchSnapshot(`retro-${tag}`, frame);
      assert.ok(frame.includes("╔") && frame.includes("╚"), "double-line frames");
      assert.ok(!frame.includes("╭"), "no rounded classic frame");
      for (const line of frame.split("\n")) assert.ok(displayWidth(line) <= size.width);
      const statusLine = app.setup.captureSpans().lines.find((line) => line.spans.some((span) => span.text.includes("medium")));
      assert.ok(statusLine, "status row rendered");
      const modelSpan = statusLine.spans.find((span) => span.text.includes("model-a"));
      assert.deepEqual(modelSpan?.bg.toInts().slice(0, 3), [0x00, 0x00, 0xaa], "classic blue status bar");
      assert.ok(statusLine.spans.some((span) => span.text.includes("/ commands")), "commands hint");
    } finally {
      app.destroy();
    }
  });

  test(`NO_COLOR at ${tag}: same layout, terminal default colours only`, async () => {
    const app = await renderApp({ ...size, terminalEnv: { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1" } });
    try {
      const frame = await app.frameWhere((text) => text.includes("LOCAL-FIRST AI WORKBENCH") && text.includes("╡ Build ╞"));
      matchSnapshot(`no-color-${tag}`, frame);
      const spans = app.setup.captureSpans().lines.flatMap((line) => line.spans);
      const coloured = spans.filter((span) => span.text.trim() && (span.fg.intent !== "default" || span.bg.intent !== "default"));
      assert.deepEqual(coloured.map((span) => span.text).slice(0, 5), [], "no painted colour");
    } finally {
      app.destroy();
    }
  });

  test(`plain at ${tag}: ASCII only`, async () => {
    const app = await renderApp({ ...size, look: "plain" });
    try {
      const frame = await app.frameWhere((text) => text.includes("[ Build ]") && text.includes("+---"));
      matchSnapshot(`plain-${tag}`, frame);
      assert.ok(isAscii(frame), `ASCII frame:\n${frame}`);
      const spans = app.setup.captureSpans().lines.flatMap((line) => line.spans);
      assert.ok(spans.every((span) => !span.text.trim() || (span.fg.intent === "default" && span.bg.intent === "default")));
    } finally {
      app.destroy();
    }
  });
}

test("classic keeps the previous rounded frame and plain status row", async () => {
  const app = await renderApp({ width: 80, height: 24, look: "classic" });
  try {
    const frame = await app.frameWhere((text) => text.includes(" Build ") && text.includes("╭"));
    assert.ok(!frame.includes("LOCAL-FIRST AI WORKBENCH"));
    assert.ok(!frame.includes("/ commands"));
  } finally {
    app.destroy();
  }
});

test("resize: the banner falls back to the compact variant and nothing overflows", async () => {
  const app = await renderApp({ width: 120, height: 40 });
  try {
    await app.frameWhere((text) => text.includes("LOCAL-FIRST AI WORKBENCH"));
    await act(async () => app.setup.resize(48, 20));
    const narrow = await app.frameWhere((text) => text.includes("░▒▓ ORVLET ▓▒░"));
    assert.ok(!narrow.includes("LOCAL-FIRST AI WORKBENCH"));
    for (const line of narrow.split("\n")) assert.ok(displayWidth(line) <= 48, `fits: ${line}`);
    await act(async () => app.setup.resize(100, 30));
    await app.frameWhere((text) => text.includes("LOCAL-FIRST AI WORKBENCH"));
  } finally {
    app.destroy();
  }
});

test("/look applies immediately: a preference result switches the running screen to plain", async () => {
  const app = await renderApp({
    width: 80,
    height: 24,
    submitPrompt: async () => ({ response: "Look: plain.", tuiPreferences: { look: "plain" } }),
  });
  try {
    await app.frameWhere((text) => text.includes("╡ Build ╞"));
    await act(async () => {
      await app.setup.mockInput.typeText("/look plain");
      app.setup.mockInput.pressEnter();
    });
    const frame = await app.frameWhere((text) => text.includes("[ Build ]"));
    assert.ok(!frame.includes("╔"), "double frames are gone");
    assert.equal(activeTuiLook().look, "plain");
  } finally {
    app.destroy();
    setActiveTuiLook("retro");
  }
});

test("the 16-colour status bar is VGA blue; the light retro look paints its gray desktop", () => {
  setActiveTuiColorDepth("16");
  setActiveTuiLook("retro");
  try {
    assert.equal(activeTuiLookChrome("dark").statusBarBackground, "#0000aa");
    assert.equal(tuiLookTokens(activeTuiLook("light")).background, "#aaaaaa");
  } finally {
    setActiveTuiColorDepth("truecolor");
  }
  assert.equal(tuiLookTokens(activeTuiLook("light")).background, "#c0c0c0");
});
