// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// retro90 (specs/tui.md, "Syntax-highlight theme"): selecting it switches the syntax colors to
// Orvlet's own Shiki registration and, under the classic look (specs/tui-retro-look.md), dresses
// chrome in the neon retro palette and the empty-transcript logo as a BBS banner; deselecting
// restores classic chrome and the plain logo.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EmptyTranscriptLogo } from "../src/app-empty-transcript.js";
import {
  highlightShikiCodeLines,
  resolveShikiTheme,
  setTuiSyntaxTheme,
} from "../src/app-shiki-highlighter.js";
import {
  activeTuiTheme,
  isRetro90ChromeActive,
  RETRO90_TUI_THEME,
  setActiveTuiColorDepth,
  setActiveTuiLook,
} from "../src/theme/index.js";

// These cases cover the classic look's compatibility with an explicit retro90 selection.
setActiveTuiLook("classic");
setActiveTuiColorDepth("truecolor");

test("retro90 resolves as its own Shiki theme in both terminal modes", () => {
  assert.equal(resolveShikiTheme("retro90", "dark"), "retro90");
  assert.equal(resolveShikiTheme("retro90", "light"), "retro90");
});

test("under the classic look, selecting retro90 switches chrome to the retro palette; deselecting restores it", () => {
  setTuiSyntaxTheme("retro90");
  try {
    assert.equal(isRetro90ChromeActive(), true);
    assert.equal(activeTuiTheme(), RETRO90_TUI_THEME);
    assert.equal(activeTuiTheme().background, "#0d0221");
    assert.equal(activeTuiTheme().accent, "#ff2fb3");
  } finally {
    setTuiSyntaxTheme("auto");
  }
  assert.equal(isRetro90ChromeActive(), false);
  assert.notEqual(activeTuiTheme().background, "#0d0221");
});

test("retro90 highlights code with the neon palette", async () => {
  setTuiSyntaxTheme("retro90");
  try {
    const lines = await highlightShikiCodeLines({
      filePath: "example.ts",
      lines: ["const answer = 'hi';"],
      mode: "dark",
    });
    assert.ok(lines, "highlighting produced segments");
    const colors = new Set(lines.flat().map((segment) => segment.color?.toLowerCase()));
    assert.ok(colors.has("#ff2fb3"), "keyword magenta present");
    assert.ok(colors.has("#ffe600"), "string yellow present");
  } finally {
    setTuiSyntaxTheme("auto");
  }
});

test("under the classic look, the empty-transcript logo is a framed BBS banner only with retro90", () => {
  setTuiSyntaxTheme("retro90");
  try {
    const banner = renderToStaticMarkup(createElement(EmptyTranscriptLogo));
    assert.ok(banner.includes("╔"), "top frame present");
    assert.ok(banner.includes("╝"), "bottom frame present");
    assert.ok(banner.includes("LOCAL-FIRST AI WORKBENCH"), "tagline present");
    assert.ok(banner.includes("██████"), "block logo present inside the frame");
  } finally {
    setTuiSyntaxTheme("auto");
  }
  const plain = renderToStaticMarkup(createElement(EmptyTranscriptLogo));
  assert.ok(plain.includes("██████"), "plain logo still renders");
  assert.ok(!plain.includes("LOCAL-FIRST AI WORKBENCH"), "no banner tagline under classic chrome");
});
