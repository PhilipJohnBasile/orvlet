// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-app-preferences.test.ts
// specs/tui.md end to end in OpenTUI's test renderer (no terminal needed): the configured status
// line, Vim mode editing the real prompt editor, a preference command's result applied, and a
// terminal notification when a turn finishes while the terminal is unfocused.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { BUILTIN_SYNTAX_THEMES, TERMINAL_SYNTAX_THEMES } from "@orvlet/shared/native-syntax";
import { TUI_SYNTAX_THEMES } from "../src/app-preferences.ts";
import { highlightShikiCodeLines, setTuiSyntaxTheme } from "../src/app-shiki-highlighter.ts";
import { ShikiDiffView } from "../src/app-shiki-diff-view.tsx";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
import type { TuiOptions, TuiSubmitPromptResult } from "../src/types.ts";
import { setActiveTuiColorDepth, setActiveTuiLook } from "../src/theme/index.ts";

/** Markdown workers can finish after the renderer becomes idle. */
async function waitForMarkdownFrame(
  setup: Awaited<ReturnType<typeof testRender>>,
  predicate: (frame: string) => boolean,
): Promise<string> {
  const maxFrames = 400;
  const frameIntervalMs = 1_000 / setup.renderer.targetFps;
  const deadline = performance.now() + maxFrames * frameIntervalMs;
  let frame = setup.captureCharFrame();
  for (let pass = 0; pass < maxFrames; pass += 1) {
    if (predicate(frame)) return frame;
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) break;
    await act(async () => {
      await sleep(Math.min(frameIntervalMs, remainingMs));
      await setup.renderOnce();
    });
    frame = setup.captureCharFrame();
  }
  assert.ok(predicate(frame), `Timed out waiting for the Markdown frame within ${maxFrames} nominal frames. Last frame:\n${frame}`);
  return frame;
}

test("status line, Vim mode, preference results and notifications in the rendered app", async () => {
  const submitted: string[] = [];
  const notifications: string[] = [];
  let focusListener: ((focus: "focused" | "blurred") => void) | undefined;
  const replies: TuiSubmitPromptResult[] = [
    { response: "First answer." },
    { response: "Status line: mode.", tuiPreferences: { statusLine: ["mode"], vimMode: false } },
  ];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    workspaceGitBranch: "feature/x",
    preferences: { statusLine: ["model", "mode", "branch"], vimMode: true },
    terminalEnv: {},
    subscribeTerminalFocus: (listener) => {
      focusListener = listener;
      return () => {
        focusListener = undefined;
      };
    },
    writeTerminalNotification: (sequence) => notifications.push(sequence),
    submitPrompt: async (prompt) => {
      submitted.push(typeof prompt === "string" ? prompt : prompt.text);
      return replies.shift() ?? { response: "Done." };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 100, height: 30 },
  );
  try {
    const frame = await setup.waitForFrame(
      (text) => text.includes("Ask before changes") && text.includes("INSERT"),
    );
    assert.match(frame, /feature\/x/u);

    await act(async () => setup.mockInput.typeText("hello world"));
    await setup.waitForFrame((text) => text.includes("hello world"));
    await act(async () => setup.mockInput.pressEscape());
    await sleep(150);
    await setup.waitForFrame((text) => text.includes("NORMAL"), { maxPasses: 400 });
    await act(async () => setup.mockInput.typeText("0dw"));
    const edited = await setup.waitForFrame(
      (text) => !text.includes("hello world") && text.includes("world"),
    );
    assert.doesNotMatch(edited, /hello/u);
    await act(async () => setup.mockInput.typeText("inew "));
    await setup.waitForFrame((text) => text.includes("new world") && text.includes("INSERT"));
    await act(async () => setup.mockInput.pressEscape());
    await sleep(150);
    await setup.waitForFrame((text) => text.includes("NORMAL"), { maxPasses: 400 });

    await act(async () => {
      focusListener?.("blurred");
      setup.mockInput.pressEnter();
    });
    await sleep(150);
    await waitForMarkdownFrame(setup, (text) => text.includes("First answer."));
    assert.deepEqual(submitted, ["new world"]);
    await setup.waitFor(() => notifications.length > 0);
    assert.deepEqual(notifications, ["\u0007"]);

    // A preference command's result is applied: the status line and Vim mode change.
    await act(async () => {
      focusListener?.("focused");
      await setup.mockInput.typeText("i/statusline mode");
      setup.mockInput.pressEnter();
    });
    await sleep(150);
    const after = await waitForMarkdownFrame(
      setup,
      (text) =>
        text.includes("Status line: mode.") && !text.includes("INSERT") && !text.includes("NORMAL"),
    );
    assert.match(after, /Ask before changes/u);
    assert.equal(submitted[1], "/statusline mode");
    assert.equal(notifications.length, 1, "no notification while the terminal is focused");
  } finally {
    setup.renderer.destroy();
  }
});

test("the speed item draws the throughput gauge from the main session's requests", async () => {
  let sink: ((event: import("@orvlet/contracts").SessionEvent) => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    preferences: { statusLine: ["model", "speed"] },
    terminalEnv: {},
    getMainSessionId: () => "main",
    subscribeSessionEvents: (listener) => {
      sink = listener;
      return () => {
        sink = undefined;
      };
    },
    submitPrompt: async () => ({ response: "Done." }),
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 100, height: 30 },
  );
  try {
    const before = await setup.waitForFrame((text) => text.includes("fixture/model-a"));
    assert.doesNotMatch(before, /tok\/s/u);
    await setup.waitFor(() => sink !== undefined);
    await act(async () => {
      for (const [id, generationMs] of [["e1", 4000], ["e2", 2000]] as const) {
        sink?.({
          id,
          sessionId: "main",
          type: "model_complete",
          payload: { usage: { outputTokens: 101 }, performance: { generationMs } },
        } as never);
      }
    });
    const frame = await setup.waitForFrame((text) => text.includes("tok/s"), { maxPasses: 400 });
    assert.match(frame, /50\.0 tok\/s ▅█/u);
  } finally {
    setup.renderer.destroy();
  }
});

test("a keymap override moves Clear draft to another key; a bad keymap is reported", async () => {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const base: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialModel: "fixture/model-a",
    submitPrompt: async () => ({ response: "unused" }),
  };
  const render = (options: TuiOptions, width = 100) =>
    testRender(
      React.createElement(TuiApp, {
        options,
        onExit: () => undefined,
        copySelection: async () => ({ status: "empty" }) as never,
        hasCopyableSelection: () => false,
      }),
      { width, height: 30 },
    );
  const setup = await render({ ...base, preferences: { keymap: { clearDraft: ["ctrl+k"] } } });
  try {
    await setup.mockInput.typeText("draft text");
    await setup.waitForFrame((text) => text.includes("draft text"));
    setup.mockInput.pressKey("u", { ctrl: true });
    await sleep(50);
    assert.match(await setup.waitForFrame((text) => text.includes("draft text")), /draft text/u);
    setup.mockInput.pressKey("k", { ctrl: true });
    await sleep(50);
    await setup.waitForFrame((text) => !text.includes("draft text"));
  } finally {
    setup.renderer.destroy();
  }
  // The status appears in the sidebar, which is shown on a wide terminal.
  const bad = await render({ ...base, preferences: { keymap: { submit: ["ctrl+u"] } } }, 180);
  try {
    await bad.waitForFrame((text) => text.includes("Keymap conflict"));
  } finally {
    bad.renderer.destroy();
  }
});

test("changing the syntax theme refreshes an already rendered diff", async () => {
  // Syntax colours need a coloured look; earlier tests rendered a NO_COLOR app (specs/tui-retro-look.md).
  setActiveTuiColorDepth("truecolor");
  setActiveTuiLook("classic");
  setTuiSyntaxTheme("github-dark");
  const setup = await testRender(
    React.createElement(ShikiDiffView, {
      filePath: "example.ts",
      structuredPatch: [
        { oldLines: 0, oldStart: 0, newLines: 1, newStart: 1, lines: ["+const answer = 42;"] },
      ],
      terminalWidth: 100,
      view: "unified",
    }),
    { width: 100, height: 8 },
  );
  const keywordColor = () =>
    setup
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text === "const")
      ?.fg.toInts()
      .slice(0, 3)
      .join(",");
  try {
    await setup.waitForFrame((frame) => frame.includes("const answer = 42;"));
    await setup.waitFor(() => keywordColor() !== undefined);
    const githubDarkKeyword = keywordColor();
    await act(async () => setTuiSyntaxTheme("dracula"));
    await setup.waitFor(() => keywordColor() !== undefined && keywordColor() !== githubDarkKeyword);
    const draculaKeyword = keywordColor();
    assert.ok(githubDarkKeyword);
    assert.ok(draculaKeyword);
    assert.notEqual(githubDarkKeyword, draculaKeyword);

    await act(async () => setTuiSyntaxTheme("github-dark"));
    await setup.waitFor(() => keywordColor() === githubDarkKeyword);
    assert.equal(keywordColor(), githubDarkKeyword);
  } finally {
    setup.renderer.destroy();
    setTuiSyntaxTheme("auto");
  }
});

test("every offered syntax theme has its own colors, and file extensions pick a language", async () => {
  const names = TUI_SYNTAX_THEMES.filter((name) => name !== "retro90");
  const palette = (name: string) => BUILTIN_SYNTAX_THEMES[name] ?? TERMINAL_SYNTAX_THEMES[name];
  assert.deepEqual(names.filter((name) => palette(name) === undefined), []);
  const palettes = new Set(names.map((name) => JSON.stringify(palette(name))));
  assert.equal(palettes.size, names.length);
  for (const filePath of ["a.ts", "a.py", "a.rs", "a.js", "a.md", "a.yml", "a.go", "Dockerfile", "Makefile"]) {
    assert.ok(await highlightShikiCodeLines({ filePath, lines: ["x"], mode: "dark" }), filePath);
  }
  assert.equal(await highlightShikiCodeLines({ filePath: "a.unknown", lines: ["x"], mode: "dark" }), undefined);
});
