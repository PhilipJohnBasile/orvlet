// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-preferences.test.ts
// Pure TUI logic of specs/tui.md: keymap, Vim state machine, status line, session cost,
// notifications and the syntax theme setting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  DEFAULT_TUI_KEYMAP,
  keyMatchesAction,
  parseTuiKeySpec,
  resolveTuiKeymap,
  textareaKeyBindings,
} from "../src/app-keymap.ts";
import {
  resolveTuiNotificationMethod,
  shouldSendTuiNotification,
  tuiApprovalNotification,
  tuiNotificationSequence,
  tuiNotificationText,
  tuiTurnEndNotification,
} from "../src/app-notifications.ts";
import { applyTuiPreferenceChanges, DEFAULT_TUI_PREFERENCES, resolveTuiPreferences } from "../src/app-preferences.ts";
import { accumulateTuiSessionCost, EMPTY_TUI_SESSION_COST, formatTuiSessionCost } from "../src/app-session-cost.ts";
import { resolveShikiTheme } from "../src/app-shiki-highlighter.ts";
import { fitTuiStatusLine, tuiStatusLineSegments } from "../src/app-status-line.ts";
import {
  accumulateTuiThroughput,
  EMPTY_TUI_THROUGHPUT,
  formatTuiThroughput,
  TUI_THROUGHPUT_HISTORY,
} from "../src/app-throughput.ts";
import {
  INITIAL_TUI_VIM_STATE,
  setTuiVimEnabled,
  TUI_VIM_UNDO_LIMIT,
  tuiVimHandleKey,
  tuiVimModeLabel,
  type TuiVimState,
} from "../src/app-vim.ts";
import { setActiveTuiColorDepth, setActiveTuiLook } from "../src/theme/index.ts";

const key = (name: string, mods: Partial<{ ctrl: boolean; meta: boolean; shift: boolean; raw: string }> = {}) => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  ...mods,
});

test("key specs parse modifiers and refuse unknown keys", () => {
  assert.deepEqual(parseTuiKeySpec("Ctrl+Shift+K"), { name: "k", ctrl: true, alt: false, shift: true });
  assert.deepEqual(parseTuiKeySpec("meta+enter"), { name: "enter", ctrl: false, alt: true, shift: false });
  assert.equal(parseTuiKeySpec("hyper+k"), undefined);
  assert.equal(parseTuiKeySpec("ctrl+"), undefined);
  assert.equal(parseTuiKeySpec("ctrl+kk"), undefined);
});

test("the default keymap matches the keys the TUI always used", () => {
  const map = DEFAULT_TUI_KEYMAP;
  assert.ok(keyMatchesAction(map, "clearDraft", key("u", { ctrl: true })));
  assert.ok(keyMatchesAction(map, "copySelection", key("y", { ctrl: true })));
  assert.ok(keyMatchesAction(map, "switchMode", key("tab", { shift: true })));
  assert.ok(keyMatchesAction(map, "pasteImage", key("v", { meta: true })));
  assert.ok(keyMatchesAction(map, "pasteImage", key("", { raw: "\x16" })));
  assert.ok(!keyMatchesAction(map, "clearDraft", key("u")));
  assert.ok(!keyMatchesAction(map, "toggleVim", key("v", { meta: true })));
  assert.deepEqual(textareaKeyBindings(map), [
    { name: "return", action: "submit" },
    { name: "linefeed", action: "submit" },
    { name: "return", shift: true, action: "newline" },
    { name: "linefeed", shift: true, action: "newline" },
  ]);
});

test("overrides replace an action's keys; conflicts, reserved keys and unknown actions fall back", () => {
  const custom = resolveTuiKeymap({ clearDraft: ["ctrl+k"], toggleVim: ["alt+v"], pasteImage: ["ctrl+v"] });
  assert.equal(custom.problem, undefined);
  assert.ok(keyMatchesAction(custom.keymap, "clearDraft", key("k", { ctrl: true })));
  assert.ok(!keyMatchesAction(custom.keymap, "clearDraft", key("u", { ctrl: true })));
  assert.ok(keyMatchesAction(custom.keymap, "toggleVim", key("v", { meta: true })));

  const conflict = resolveTuiKeymap({ submit: ["ctrl+u"] });
  assert.equal(conflict.keymap, DEFAULT_TUI_KEYMAP);
  assert.match(conflict.problem ?? "", /Keymap conflict: ctrl\+u is bound to submit and clearDraft/u);
  assert.match(resolveTuiKeymap({ clearDraft: ["ctrl+c"] }).problem ?? "", /ctrl\+c is reserved/u);
  assert.match(resolveTuiKeymap({ submit: ["escape"] }).problem ?? "", /escape is reserved/u);
  assert.match(resolveTuiKeymap({ launchRocket: ["ctrl+r"] }).problem ?? "", /Unknown keymap action/u);
  assert.match(resolveTuiKeymap({ clearDraft: ["ctrl+??"] }).problem ?? "", /Unknown key/u);
});

function vim(keys: string[], text: string, cursor: number, state: TuiVimState = { ...INITIAL_TUI_VIM_STATE, mode: "normal" }) {
  let current = { state, text, cursor, actions: [] as string[] };
  for (const name of keys) {
    const pressed =
      name === "Esc"
        ? key("escape")
        : name === "BS"
          ? key("backspace")
          : name === "C-r"
            ? key("r", { ctrl: true })
            : name === "Enter"
          ? key("return")
          : { ...key(name.toLowerCase(), { shift: name !== name.toLowerCase() }), sequence: name };
    const result = tuiVimHandleKey(current.state, { text: current.text, cursor: current.cursor }, pressed);
    // Keys Vim passes on in insert mode are typed by the prompt editor; emulate it here.
    if (!result.consumed && result.state.mode === "insert" && (name.length === 1 || name === "BS")) {
      const at = result.cursor;
      const typed =
        name === "BS"
          ? { text: result.text.slice(0, Math.max(0, at - 1)) + result.text.slice(at), cursor: Math.max(0, at - 1) }
          : { text: result.text.slice(0, at) + name + result.text.slice(at), cursor: at + 1 };
      current = { state: result.state, ...typed, actions: current.actions };
      continue;
    }
    current = {
      state: result.state,
      text: result.text,
      cursor: result.cursor,
      actions: result.action ? [...current.actions, result.action] : current.actions,
    };
  }
  return current;
}

test("Vim: escape enters normal mode, motions and counts move the cursor", () => {
  const inserted = tuiVimHandleKey(INITIAL_TUI_VIM_STATE, { text: "hello", cursor: 5 }, key("escape"));
  assert.equal(inserted.consumed, true);
  assert.equal(inserted.state.mode, "normal");
  assert.equal(inserted.cursor, 4);
  // Insert mode passes every other key on.
  assert.equal(tuiVimHandleKey(INITIAL_TUI_VIM_STATE, { text: "", cursor: 0 }, key("x")).consumed, false);

  assert.equal(vim(["0"], "one two three", 8).cursor, 0);
  assert.equal(vim(["$"], "one two three", 0).cursor, 12);
  assert.equal(vim(["w"], "one two three", 0).cursor, 4);
  assert.equal(vim(["2", "w"], "one two three", 0).cursor, 8);
  assert.equal(vim(["b"], "one two three", 8).cursor, 4);
  assert.equal(vim(["e"], "one two three", 0).cursor, 2);
  assert.equal(vim(["^"], "   indented", 9).cursor, 3);
  assert.equal(vim(["j"], "ab\ncdef", 1).cursor, 4);
  assert.equal(vim(["k"], "ab\ncdef", 5).cursor, 1);
  assert.deepEqual(vim(["k"], "one line", 3).actions, ["historyPrevious"]);
  assert.deepEqual(vim(["j"], "one line", 3).actions, ["historyNext"]);
  assert.deepEqual(vim(["Enter"], "send me", 2).actions, ["submit"]);
});

test("Vim: operators, registers, paste and undo", () => {
  assert.equal(vim(["x"], "abc", 1).text, "ac");
  assert.equal(vim(["d", "w"], "one two three", 4).text, "one three");
  assert.equal(vim(["D"], "one two three", 3).text, "one");
  assert.equal(vim(["d", "d"], "first\nsecond\nthird", 8).text, "first\nthird");
  assert.equal(vim(["2", "d", "d"], "a\nb\nc", 0).text, "c");
  assert.equal(vim(["d", "d"], "only", 2).text, "");
  const changed = vim(["c", "w"], "one two", 0);
  assert.equal(changed.text, " two");
  assert.equal(changed.state.mode, "insert");
  assert.equal(vim(["c", "c"], "a\nbcd\ne", 3).text, "a\n\ne");
  const pasted = vim(["x", "p"], "abc", 0);
  assert.equal(pasted.text, "bac");
  const linePaste = vim(["d", "d", "p"], "one\ntwo", 0);
  assert.equal(linePaste.text, "two\none");
  const undone = vim(["d", "w", "u"], "one two", 0);
  assert.equal(undone.text, "one two");
  // Unknown printable keys do nothing in normal mode, but are consumed.
  const ignored = tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "abc", cursor: 1 }, key("z"));
  assert.equal(ignored.consumed, true);
  assert.equal(ignored.text, "abc");
  // Control keys and escape in normal mode go on (Ctrl-C, interrupt).
  assert.equal(tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "", cursor: 0 }, key("c", { ctrl: true })).consumed, false);
  assert.equal(tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "", cursor: 0 }, key("escape")).consumed, false);
});

test("Vim: entering insert mode with i, a, A, I, o and O", () => {
  assert.deepEqual([vim(["i"], "abc", 1).cursor, vim(["i"], "abc", 1).state.mode], [1, "insert"]);
  assert.equal(vim(["a"], "abc", 1).cursor, 2);
  assert.equal(vim(["A"], "abc\ndef", 1).cursor, 3);
  assert.equal(vim(["I"], "  abc", 4).cursor, 2);
  const below = vim(["o"], "abc\ndef", 1);
  assert.equal(below.text, "abc\n\ndef");
  assert.equal(below.cursor, 4);
  const above = vim(["O"], "abc\ndef", 5);
  assert.equal(above.text, "abc\n\ndef");
  assert.equal(above.cursor, 4);
  assert.equal(setTuiVimEnabled({ ...INITIAL_TUI_VIM_STATE, mode: "normal", register: "x" }, false).mode, "insert");
});

test("Vim: r and R replace, Backspace restores, escape returns to normal mode", () => {
  assert.equal(vim(["r", "X"], "abc", 1).text, "aXc");
  const counted = vim(["2", "r", "z"], "abcd", 1);
  assert.deepEqual([counted.text, counted.cursor], ["azzd", 2]);
  assert.equal(vim(["5", "r", "z"], "abc", 1).text, "abc");
  const replaced = vim(["R", "X", "Y", "Z", "W"], "abc", 1);
  assert.equal(replaced.text, "aXYZW");
  assert.equal(replaced.state.mode, "replace");
  assert.equal(tuiVimModeLabel(replaced.state), "REPLACE");
  const restored = vim(["R", "X", "Y", "Z", "BS", "BS", "Esc"], "abc", 1);
  assert.deepEqual([restored.text, restored.state.mode], ["aXc", "normal"]);
  assert.equal(vim(["R", "X", "Esc", "u"], "abc", 1).text, "abc");
});

test("Vim: dot repeats normal-mode changes and insert sessions as one undo step", () => {
  assert.equal(vim(["x", "."], "abcd", 0).text, "cd");
  assert.equal(vim(["d", "w", "."], "one two three", 0).text, "three");
  assert.equal(vim(["r", "q", "l", "."], "abc", 0).text, "qqc");
  const changed = vim(["c", "w", "n", "e", "w", "Esc", "w", "."], "one two", 0);
  assert.equal(changed.text, "new new");
  const withBackspace = vim(["A", "x", "y", "BS", "Esc", "0", "."], "ab", 0);
  assert.equal(withBackspace.text, "abxx");
  const repeated = vim(["x", "2", "."], "abcdef", 0);
  assert.equal(repeated.text, "def");
  assert.equal(vim(["x", "2", ".", "u"], "abcdef", 0).text, "bcdef");
  // Nothing to repeat: consumed, unchanged.
  assert.equal(vim(["."], "abc", 0).text, "abc");
});

test("Vim: / and ? search with n and N, wrapping, misses and cancel", () => {
  const found = vim(["/", "t", "w", "o", "Enter"], "one two one two", 0);
  assert.deepEqual([found.cursor, found.state.mode], [4, "normal"]);
  assert.equal(found.actions.length, 0);
  assert.equal(vim(["/", "t", "w", "o", "Enter", "n"], "one two one two", 0).cursor, 12);
  assert.equal(vim(["/", "t", "w", "o", "Enter", "n", "n"], "one two one two", 0).cursor, 4);
  assert.equal(vim(["/", "t", "w", "o", "Enter", "N"], "one two one two", 0).cursor, 12);
  assert.equal(vim(["?", "o", "n", "e", "Enter"], "one two one two", 14).cursor, 8);
  const typing = vim(["/", "a", "b"], "xyz", 0);
  assert.equal(tuiVimModeLabel(typing.state), "/ab");
  const missed = tuiVimHandleKey(typing.state, { text: "xyz", cursor: 0 }, key("return"));
  assert.equal(missed.message, "Pattern not found: ab");
  assert.equal(missed.cursor, 0);
  assert.equal(vim(["/", "x", "Esc"], "abc", 1).state.mode, "normal");
  assert.equal(vim(["/", "BS"], "abc", 1).state.mode, "normal");
  const reused = vim(["/", "b", "Enter", "0", "/", "Enter"], "abcb", 0);
  assert.equal(reused.cursor, 1);
  assert.equal(tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "a", cursor: 0 }, key("n")).message, "No previous search.");
});

test("Vim: multi-level undo and Ctrl+R redo", () => {
  const edited = vim(["x", "x", "x"], "abcdef", 0);
  assert.equal(edited.text, "def");
  assert.equal(vim(["x", "x", "x", "u", "u"], "abcdef", 0).text, "bcdef");
  assert.equal(vim(["x", "x", "x", "u", "u", "u"], "abcdef", 0).text, "abcdef");
  assert.equal(vim(["x", "x", "x", "u", "u", "u", "u"], "abcdef", 0).text, "abcdef");
  assert.equal(vim(["x", "x", "u", "u", "C-r"], "abcdef", 0).text, "bcdef");
  assert.equal(vim(["x", "x", "u", "u", "C-r", "C-r"], "abcdef", 0).text, "cdef");
  // A new change clears the redo history.
  assert.equal(vim(["x", "x", "u", "D", "C-r"], "abcdef", 0).text, "");
  // An insert session is one undo step.
  assert.equal(vim(["A", "1", "2", "Esc", "x", "u", "u"], "ab", 0).text, "ab");
  const atEnd = tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "a", cursor: 0 }, key("r", { ctrl: true }));
  assert.equal(atEnd.message, "Already at the newest change.");
  const atStart = tuiVimHandleKey({ ...INITIAL_TUI_VIM_STATE, mode: "normal" }, { text: "a", cursor: 0 }, key("u"));
  assert.equal(atStart.message, "Already at the oldest change.");
  let state: TuiVimState = { ...INITIAL_TUI_VIM_STATE, mode: "normal" };
  let text = "x".repeat(150);
  for (let index = 0; index < 120; index += 1) {
    const result = tuiVimHandleKey(state, { text, cursor: 0 }, key("x"));
    state = result.state;
    text = result.text;
  }
  assert.equal(state.undo.length, TUI_VIM_UNDO_LIMIT);
});

test("status line items, formatting and fitting", () => {
  const data = {
    model: "local/qwen3",
    effort: "high",
    mode: "build",
    contextUsed: 12_345,
    contextWindow: 100_000,
    cost: { costUsd: 0.1234, unpricedRequests: 0, seenEventIds: new Set<string>() },
    branch: "feature/x",
  };
  const segments = tuiStatusLineSegments(["model", "mode", "context", "cost", "branch"], data);
  assert.deepEqual(
    segments.map((segment) => segment.text),
    ["local/qwen3", "Ask before changes", "ctx 12.3K (12%)", "$0.1234", "feature/x"],
  );
  assert.deepEqual(tuiStatusLineSegments(["context", "branch"], { ...data, contextUsed: undefined, branch: "" }), []);
  const fitted = fitTuiStatusLine(segments, 40);
  assert.ok(fitted.length < segments.length);
  assert.equal(fitted[0]?.text, "local/qwen3");
});

function modelComplete(id: string, sessionId: string, costUsd?: number): SessionEvent {
  return {
    id,
    sessionId,
    type: SessionEventType.ModelComplete,
    payload: { cost: { providerId: "p", modelId: "m", ...(costUsd === undefined ? {} : { costUsd }) } },
  } as unknown as SessionEvent;
}

function timedComplete(id: string, sessionId: string, outputTokens: number, generationMs?: number): SessionEvent {
  return {
    id,
    sessionId,
    type: SessionEventType.ModelComplete,
    payload: { usage: { outputTokens }, ...(generationMs === undefined ? {} : { performance: { generationMs } }) },
  } as unknown as SessionEvent;
}

test("the speed gauge shows the latest measured request and a sparkline of recent ones", () => {
  let speed = EMPTY_TUI_THROUGHPUT;
  assert.equal(formatTuiThroughput(speed), undefined);
  assert.deepEqual(tuiStatusLineSegments(["speed"], { model: "m", effort: "", cost: EMPTY_TUI_SESSION_COST, throughput: speed }), []);
  // 101 tokens: 100 after the first, over 2 s.
  speed = accumulateTuiThroughput(speed, timedComplete("e1", "main", 101, 2000), "main");
  speed = accumulateTuiThroughput(speed, timedComplete("e1", "main", 101, 2000), "main");
  // Unmeasured, single-token and child-session requests are skipped.
  speed = accumulateTuiThroughput(speed, timedComplete("e2", "main", 50), "main");
  speed = accumulateTuiThroughput(speed, timedComplete("e3", "main", 1, 10), "main");
  speed = accumulateTuiThroughput(speed, timedComplete("e4", "child", 1000, 10), "main");
  assert.deepEqual(speed.recent, [50]);
  speed = accumulateTuiThroughput(speed, timedComplete("e5", "main", 201, 1000), "main");
  speed = accumulateTuiThroughput(speed, timedComplete("e6", "main", 101, 4000), "main");
  assert.equal(formatTuiThroughput(speed), "25.0 tok/s ▃█▂");
  assert.deepEqual(
    tuiStatusLineSegments(["model", "speed"], { model: "m", effort: "", cost: EMPTY_TUI_SESSION_COST, throughput: speed }).map((segment) => segment.text),
    ["m", "25.0 tok/s ▃█▂"],
  );
  for (let index = 0; index < 20; index += 1) {
    speed = accumulateTuiThroughput(speed, timedComplete(`x${index}`, "main", 1001, 1000), "main");
  }
  assert.equal(speed.recent.length, TUI_THROUGHPUT_HISTORY);
  assert.equal(formatTuiThroughput(speed), `1000 tok/s ${"█".repeat(TUI_THROUGHPUT_HISTORY)}`);
});

test("session cost counts each main-session request once and marks unpriced ones", () => {
  let cost = EMPTY_TUI_SESSION_COST;
  assert.equal(formatTuiSessionCost(cost), "—");
  cost = accumulateTuiSessionCost(cost, modelComplete("e1", "main", 0.5), "main");
  cost = accumulateTuiSessionCost(cost, modelComplete("e1", "main", 0.5), "main");
  cost = accumulateTuiSessionCost(cost, modelComplete("e2", "child", 9), "main");
  assert.equal(cost.costUsd, 0.5);
  assert.equal(formatTuiSessionCost(cost), "$0.50");
  cost = accumulateTuiSessionCost(cost, modelComplete("e3", "main"), "main");
  assert.equal(cost.unpricedRequests, 1);
  assert.equal(formatTuiSessionCost(cost), "≥ $0.50");
});

test("notifications: method per terminal, sequences, transitions and focus", () => {
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "iTerm.app" }), "osc9");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM: "xterm-kitty" }), "osc9");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM: "foot" }), "osc777");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "iTerm.app", TMUX: "/tmp/tmux" }), "bell");
  // Apple Terminal has no OSC notifications: a native banner when the CLI can post one, else BEL.
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "Apple_Terminal" }), "bell");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "Apple_Terminal" }, { macos: true }), "macos");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "Apple_Terminal", TMUX: "/tmp/tmux" }, { macos: true }), "bell");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "Apple_Terminal", SSH_CONNECTION: "10.0.0.2 52000 10.0.0.1 22" }, { macos: true }), "bell");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "Apple_Terminal", SSH_TTY: "/dev/ttys004" }, { macos: true }), "bell");
  // Other terminals keep their escape sequences even when banners are available.
  assert.equal(resolveTuiNotificationMethod("auto", { TERM_PROGRAM: "iTerm.app" }, { macos: true }), "osc9");
  assert.equal(resolveTuiNotificationMethod("auto", { TERM: "xterm-256color" }, { macos: true }), "bell");
  assert.equal(resolveTuiNotificationMethod("macos", {}, { macos: true }), "macos");
  assert.equal(resolveTuiNotificationMethod("macos", { TERM_PROGRAM: "Apple_Terminal" }), "bell");
  assert.equal(resolveTuiNotificationMethod("off", { TERM_PROGRAM: "iTerm.app" }), "off");
  assert.equal(resolveTuiNotificationMethod("off", { TERM_PROGRAM: "Apple_Terminal" }, { macos: true }), "off");
  assert.equal(tuiNotificationSequence("macos", "turn-finished"), "");
  assert.equal(tuiNotificationText("approval-needed"), "Orvlet: approval needed.");
  assert.equal(tuiNotificationSequence("osc9", "turn-finished"), "\u001b]9;Orvlet: the turn finished.\u0007");
  assert.equal(tuiNotificationSequence("osc777", "approval-needed"), "\u001b]777;notify;Orvlet;Orvlet: approval needed.\u0007");
  assert.equal(tuiNotificationSequence("bell", "turn-finished"), "\u0007");
  assert.equal(tuiNotificationSequence("off", "turn-finished"), "");

  assert.equal(tuiTurnEndNotification(false), "turn-finished");
  assert.equal(tuiTurnEndNotification(true), undefined);
  assert.equal(tuiApprovalNotification(0, 1), "approval-needed");
  assert.equal(tuiApprovalNotification(1, 2), undefined);
  assert.equal(tuiApprovalNotification(2, 0), undefined);
  assert.equal(tuiApprovalNotification(0, 0), undefined);

  assert.equal(shouldSendTuiNotification("unfocused", "blurred"), true);
  assert.equal(shouldSendTuiNotification("unfocused", "focused"), false);
  assert.equal(shouldSendTuiNotification("unfocused", "unknown"), false);
  assert.equal(shouldSendTuiNotification("always", "focused"), true);
});

test("preferences resolve over the defaults and commands change single keys", () => {
  const resolved = resolveTuiPreferences({ statusLine: ["mode"], vimMode: true, keymap: { submit: ["ctrl+u"] } });
  assert.deepEqual(resolved.preferences.statusLine, ["mode"]);
  assert.equal(resolved.preferences.vimMode, true);
  assert.equal(resolved.preferences.keymap, DEFAULT_TUI_KEYMAP);
  assert.equal(resolved.problems.length, 1);
  const changed = applyTuiPreferenceChanges(DEFAULT_TUI_PREFERENCES, { notifications: { method: "bell" }, syntaxTheme: "nord" });
  assert.deepEqual(changed.notifications, { method: "bell", when: "unfocused" });
  assert.equal(changed.syntaxTheme, "nord");
  assert.equal(changed.vimMode, false);
});

test("syntax theme: auto follows the terminal and the look, a name is used as is", () => {
  setActiveTuiColorDepth("truecolor");
  setActiveTuiLook("classic");
  assert.equal(resolveShikiTheme("auto", "dark"), "github-dark");
  assert.equal(resolveShikiTheme("auto", "light"), "github-light");
  assert.equal(resolveShikiTheme("dracula", "light"), "dracula");
  // specs/tui-retro-look.md: the dark retro look resolves auto to retro90; light keeps github-light.
  setActiveTuiLook("retro");
  assert.equal(resolveShikiTheme("auto", "dark"), "retro90");
  assert.equal(resolveShikiTheme("auto", "light"), "github-light");
  assert.equal(resolveShikiTheme("dracula", "dark"), "dracula");
  setActiveTuiColorDepth("none");
  assert.equal(resolveShikiTheme("auto", "dark"), "github-dark");
  setActiveTuiColorDepth("truecolor");
});
