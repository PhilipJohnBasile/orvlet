// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-v508-additions.test.tsx
// specs/tui-v508-terminal-additions.md in OpenTUI's test renderer (no terminal): cleared-draft restore,
// prompt-history search, the leader overlay, raw scrollback and the footer pet, plus the pure
// sprite, leader and history-merge rules. The clipboard and history store are injected boundaries.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { parseTuiPetSprite, resolveTuiKeymap, resolveTuiLeader, DEFAULT_TUI_LEADER } from "@orvlet/contracts";
import { TuiApp } from "../src/app.tsx";
import { mergeHistoryMatches } from "../src/app-v508-controls.ts";
import { BUILTIN_TUI_PETS, tuiPetFrame, tuiPetState } from "../src/app-pet.tsx";
import { RAW_SCROLLBACK_PANE_TEXT, RawScrollbackLog, rawFooterHeight, rawMessageText, sanitizeRawTerminalText } from "../src/app-raw-transcript.tsx";
import type { TuiOptions, TuiPromptInput, TuiSubmitPromptResult } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Setup = Awaited<ReturnType<typeof testRender>>;

async function frameWhere(setup: Setup, predicate: (frame: string) => boolean, label = "frame"): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 150; attempt += 1) {
    await act(async () => sleep(60));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`${label} never matched:\n${frame}`);
}

function baseOptions(overrides: Partial<TuiOptions>): TuiOptions {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  return {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    terminalEnv: {},
    submitPrompt: async () => ({ response: "Done." }),
    ...overrides,
  };
}

async function render(options: TuiOptions, width = 110, height = 34): Promise<Setup> {
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width, height, exitOnCtrlC: false },
  );
  await frameWhere(setup, (text) => text.includes("Type a prompt"), "startup");
  return setup;
}

const textOf = (prompt: TuiPromptInput) => (typeof prompt === "string" ? prompt : prompt.text);

test("Ctrl+C keeps the cleared draft with its image; Up restores it before history; sending empties the slot", async () => {
  const prompts: TuiPromptInput[] = [];
  const recalls: number[] = [];
  const setup = await render(
    baseOptions({
      readClipboardImage: async () => ({ dataUrl: `data:image/png;base64,${PNG_BASE64}`, mediaType: "image/png" }),
      recallPreviousInput: async (skip) => {
        recalls.push(skip ?? 0);
        return { text: "older history prompt" };
      },
      submitPrompt: async (prompt) => {
        prompts.push(prompt);
        return { response: "Sent." };
      },
    }),
  );
  try {
    await act(async () => setup.mockInput.typeText("describe this "));
    await act(async () => setup.mockInput.pressKey("v", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("describe this [image #1]"), "image attached");
    await act(async () => setup.mockInput.pressKey("c", { ctrl: true }));
    await frameWhere(setup, (text) => !text.includes("describe this"), "draft cleared");
    await act(async () => setup.mockInput.pressArrow("up"));
    await frameWhere(
      setup,
      (text) => text.includes("describe this [image #1]"),
      "draft restored",
    );
    assert.deepEqual(recalls, [], "history is not read while the slot holds a draft");
    await act(async () => setup.mockInput.pressEnter());
    await frameWhere(setup, (text) => text.includes("Sent."), "sent");
    assert.equal(prompts.length, 1);
    const sent = prompts[0] as Exclude<TuiPromptInput, string>;
    assert.match(sent.text, /describe this \[image #1\]/u);
    assert.equal(sent.attachments?.length, 1);
    // The slot is empty after the send: Up now walks input history.
    await act(async () => setup.mockInput.pressArrow("up"));
    await frameWhere(setup, (text) => text.includes("older history prompt"), "history after send");
    assert.equal(recalls.length, 1);
  } finally {
    setup.renderer.destroy();
  }
});

test("Ctrl+R searches screen and stored prompts; Enter inserts unsent; Escape restores the draft", async () => {
  const submitted: string[] = [];
  const queries: string[] = [];
  const setup = await render(
    baseOptions({
      searchInputHistory: async (query) => {
        queries.push(query);
        return [{ text: "beta stored prompt" }, { text: "gamma other workspace" }];
      },
      submitPrompt: async (prompt) => {
        submitted.push(textOf(prompt));
        return { response: "Answered." };
      },
    }),
  );
  try {
    await act(async () => setup.mockInput.typeText("alpha sent on screen"));
    await act(async () => setup.mockInput.pressEnter());
    await frameWhere(setup, (text) => text.includes("Answered."), "first reply");
    await act(async () => setup.mockInput.typeText("keep me"));
    await act(async () => setup.mockInput.pressKey("r", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Search prompt history") && text.includes("alpha sent on screen"), "bar open");
    await act(async () => setup.mockInput.typeText("beta"));
    const filtered = await frameWhere(setup, (text) => text.includes("history: beta") && text.includes("beta stored prompt"), "filtered");
    assert.doesNotMatch(filtered, /> alpha sent on screen/u);
    await act(async () => setup.mockInput.pressEnter());
    await frameWhere(setup, (text) => !text.includes("Search prompt history") && text.includes("beta stored prompt"), "inserted");
    assert.deepEqual(submitted, ["alpha sent on screen"], "Enter in the bar does not send");
    assert.ok(queries.includes("beta"));
    // Escape restores what was in the composer.
    await act(async () => setup.mockInput.pressKey("r", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Search prompt history"), "reopened");
    await act(async () => setup.mockInput.typeText("gamma"));
    await frameWhere(setup, (text) => text.includes("history: gamma"), "gamma");
    await act(async () => setup.mockInput.pressEscape());
    await frameWhere(
      setup,
      (text) => !text.includes("Search prompt history") && text.includes("beta stored prompt") && !text.includes("history: gamma"),
      "cancelled",
    );
  } finally {
    setup.renderer.destroy();
  }
});

test("the leader overlay lists bindings, runs one, stays on an unlisted key and closes on Escape", async () => {
  const submitted: string[] = [];
  const setup = await render(
    baseOptions({
      submitPrompt: async (prompt) => {
        submitted.push(textOf(prompt));
        return { response: "Command ran." };
      },
    }),
  );
  try {
    await act(async () => setup.mockInput.pressKey("x", { ctrl: true }));
    const open = await frameWhere(setup, (text) => text.includes("Leader ctrl+x") && text.includes("n  Run /new"), "panel");
    assert.match(open, /r {2}Toggle raw scrollback/u);
    assert.match(open, /b {2}Show or hide the sidebar/u);
    await act(async () => setup.mockInput.pressKey("z"));
    await frameWhere(setup, (text) => text.includes("No command on z.") && text.includes("Leader ctrl+x"), "unlisted");
    await act(async () => setup.mockInput.pressEscape());
    await frameWhere(setup, (text) => !text.includes("Leader ctrl+x"), "closed");
    assert.deepEqual(submitted, []);
    await act(async () => setup.mockInput.pressKey("x", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Leader ctrl+x"), "panel again");
    await act(async () => setup.mockInput.pressKey("c"));
    await frameWhere(setup, () => submitted.length > 0, "command submitted");
    assert.deepEqual(submitted, ["/compact"]);
  } finally {
    setup.renderer.destroy();
  }
});

test("a leader key that conflicts with the keymap is reported and the leader is off", async () => {
  const setup = await render(baseOptions({ preferences: { leader: { key: "ctrl+f", bindings: { n: "/new" } } } }));
  try {
    // The status bar names the problem (the same text the pure resolver returns).
    assert.equal(
      resolveTuiLeader({ key: "ctrl+f", bindings: { n: "/new" } }, resolveTuiKeymap(undefined).keymap).problem,
      "Leader key ctrl+f is already bound to searchTranscript; leader off.",
    );
    await act(async () => setup.mockInput.pressKey("f", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Search transcript") && !text.includes("Leader ctrl+f"), "transcript search");
  } finally {
    setup.renderer.destroy();
  }
});

const MARKDOWN_REPLY = [
  "Here is the plan:",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
].join("\n");

test("raw scrollback prints the exact reply into the terminal scrollback above a footer, and toggling back restores formatting", async () => {
  const replies: TuiSubmitPromptResult[] = [{ response: MARKDOWN_REPLY }];
  const setup = await render(
    baseOptions({ submitPrompt: async () => replies.shift() ?? { response: "Done." } }),
    120,
    44,
  );
  // The renderer's captured stdout: what raw mode hands to the terminal's own scrollback.
  const renderer = setup.renderer as unknown as {
    screenMode: string;
    externalOutputMode: string;
    footerHeight: number;
    interceptCapturedWrite: (chunk: unknown, encoding?: unknown, callback?: unknown) => boolean;
  };
  const captured: string[] = [];
  const intercept = renderer.interceptCapturedWrite.bind(renderer);
  renderer.interceptCapturedWrite = (chunk, encoding, callback) => {
    captured.push(String(chunk));
    return intercept(chunk, encoding, callback);
  };
  try {
    await act(async () => setup.mockInput.typeText("show"));
    await act(async () => setup.mockInput.pressEnter());
    const formatted = await frameWhere(setup, (text) => text.includes("const answer = 42;") && text.includes("Here is the plan:"), "formatted");
    assert.doesNotMatch(formatted, /```ts/u, "formatted mode renders the fence");
    // OpenTUI's test renderer starts on the main screen; the real TUI starts on the alternate screen.
    const startMode = renderer.screenMode;
    await act(async () => setup.mockInput.pressKey("x", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Leader ctrl+x"), "leader");
    await act(async () => setup.mockInput.pressKey("r"));
    const raw = await frameWhere(setup, (text) => text.includes(RAW_SCROLLBACK_PANE_TEXT), "raw");
    assert.doesNotMatch(raw, /```ts/u, "the footer does not draw the transcript");
    assert.equal(renderer.screenMode, "split-footer");
    assert.equal(renderer.externalOutputMode, "capture-stdout");
    assert.equal(renderer.footerHeight, 18);
    const expected = ["You", "show", "", "Orvlet", ...MARKDOWN_REPLY.split("\n"), ""].map((line) => `${line}\n`).join("");
    assert.equal(captured.join(""), expected, "the scrollback gets the exact text, LF line ends, nothing else");
    await act(async () => setup.mockInput.pressKey("x", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Leader ctrl+x"), "leader again");
    await act(async () => setup.mockInput.pressKey("r"));
    await frameWhere(setup, (text) => !text.includes("```ts") && text.includes("const answer = 42;"), "back");
    assert.equal(renderer.screenMode, startMode, "the earlier screen mode is restored");
    assert.equal(renderer.externalOutputMode, "passthrough");
    // Entering raw mode again writes nothing new: the reply is already in the scrollback.
    const before = captured.join("");
    await act(async () => setup.mockInput.pressKey("x", { ctrl: true }));
    await frameWhere(setup, (text) => text.includes("Leader ctrl+x"), "leader third");
    await act(async () => setup.mockInput.pressKey("r"));
    await frameWhere(setup, (text) => text.includes(RAW_SCROLLBACK_PANE_TEXT), "raw again");
    assert.equal(captured.join(""), before);
  } finally {
    setup.renderer.destroy();
  }
});

test("the footer pet follows the turn state and hides in a narrow terminal", async () => {
  let release: (() => void) | undefined;
  const setup = await render(
    baseOptions({
      preferences: { pet: { name: "pip" }, reducedMotion: true },
      submitPrompt: () =>
        new Promise<TuiSubmitPromptResult>((resolve) => {
          release = () => resolve({ response: "Finished." });
        }),
    }),
  );
  try {
    await frameWhere(setup, (text) => /\[o_o\](?! \.)/u.test(text), "idle pet");
    await act(async () => setup.mockInput.typeText("work"));
    await act(async () => setup.mockInput.pressEnter());
    // Reduced motion: the first running frame only.
    await frameWhere(setup, (text) => text.includes("[o_o] .") && !text.includes("[o_o] .."), "running pet");
    await act(async () => release?.());
    await frameWhere(setup, (text) => text.includes("[^_^]!"), "done pet");
  } finally {
    setup.renderer.destroy();
  }
  const narrow = await render(baseOptions({ preferences: { pet: { name: "pip" } } }), 60, 30);
  try {
    const frame = await frameWhere(narrow, (text) => text.includes("Type a prompt"), "narrow");
    assert.doesNotMatch(frame, /\[o_o\]/u);
  } finally {
    narrow.renderer.destroy();
  }
});

test("pure rules: sprite validation, leader resolution, history merge, pet frames and raw text", () => {
  const sprite = parseTuiPetSprite(
    JSON.stringify({ version: 1, name: "Dot", frames: { idle: ["\u001b[32m(.)\u001b[0m"], running: ["(o)", "(O)"] } }),
  );
  assert.ok(!("problem" in sprite));
  if (!("problem" in sprite)) {
    assert.deepEqual(sprite.frames.idle[0], [[{ text: "(.)", color: "#0dbc79" }]]);
    assert.equal(tuiPetFrame(sprite, "input", 3, false), sprite.frames.idle[0], "a missing state uses idle");
    assert.equal(tuiPetFrame(sprite, "running", 1, false), sprite.frames.running![1]);
    assert.equal(tuiPetFrame(sprite, "running", 1, true), sprite.frames.running![0]);
  }
  for (const [text, problem] of [
    ["{", "not valid JSON"],
    [JSON.stringify({ version: 1, name: "X", frames: { running: ["a"] } }), "frames.idle is required"],
    [JSON.stringify({ version: 1, name: "X", frames: { idle: ["\u001b]0;title\u0007"] } }), "only ANSI colour"],
    [JSON.stringify({ version: 1, name: "X", frames: { idle: ["x".repeat(17)] } }), "wider than 16"],
    [JSON.stringify({ version: 1, name: "X", frames: { idle: ["a\nb\nc"] } }), "more than 2 lines"],
    [JSON.stringify({ version: 1, name: "X", frames: { idle: ["\u001b[1m"] } }), "foreground colour"],
    ["x".repeat(9000), "larger than 8 KiB"],
  ] as const) {
    const result = parseTuiPetSprite(text);
    assert.ok("problem" in result && result.problem.includes(problem), `${problem}: ${JSON.stringify(result)}`);
  }
  const keymap = resolveTuiKeymap(undefined).keymap;
  assert.ok(resolveTuiLeader(DEFAULT_TUI_LEADER, keymap).leader);
  assert.equal(resolveTuiLeader({ key: null, bindings: {} }, keymap).leader, null);
  assert.match(resolveTuiLeader({ key: "ctrl+c", bindings: {} }, keymap).problem ?? "", /reserved/u);
  assert.match(resolveTuiLeader({ key: "ctrl+o", bindings: { q: "rm -rf" } }, keymap).problem ?? "", /neither a leader action/u);
  assert.deepEqual(
    mergeHistoryMatches("Fix", ["fix the tests", "other"], [{ text: "Fix lint" }, { text: "fix the tests" }]).map((entry) => entry.text),
    ["fix the tests", "Fix lint"],
  );
  assert.equal(tuiPetState({ busy: false, waitingForUser: true, doneUntilMs: 0, nowMs: 1 }), "input");
  assert.equal(tuiPetState({ busy: false, waitingForUser: false, doneUntilMs: 10, nowMs: 5 }), "done");
  assert.ok(BUILTIN_TUI_PETS.moth.frames.idle.length > 0);
  assert.deepEqual(
    rawMessageText({ role: "agent", content: "", parts: [{ type: "text", text: "**bold**" }, { type: "tool", toolName: "Bash", status: "completed", toolCallId: "c", detailLines: [] }] }),
    { label: "Orvlet", body: "**bold**\nTool Bash: completed" },
  );
  assert.equal(sanitizeRawTerminalText("a\r\nb\x1b[31mc\u009bd\x07e\tf\x7f"), "a\nb\uFFFD[31mc\uFFFDd\uFFFDe\tf\uFFFD");
  const log = new RawScrollbackLog();
  const user = { role: "user" as const, content: "hi" };
  const streaming = { role: "agent" as const, content: "par", streaming: true };
  assert.equal(log.next([user, streaming]), "You\nhi\n\n", "a streaming message is held back");
  const done = { role: "agent" as const, content: "full\nreply" };
  assert.equal(log.next([user, done]), "Orvlet\nfull\nreply\n\n");
  assert.equal(log.next([user, done]), "", "written once");
  assert.equal(log.next([{ role: "system" as const, content: "new session" }]), "System\nnew session\n\n", "a replaced transcript is written in full");
  assert.equal(log.next([{ role: "timeline" as const, content: "" }]), "", "timeline rows are omitted");
  assert.deepEqual([rawFooterHeight(50), rawFooterHeight(20), rawFooterHeight(12), rawFooterHeight(6)], [18, 14, 8, 6]);
});
