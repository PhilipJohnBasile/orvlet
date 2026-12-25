// Vim mode for the TUI input (specs/tui.md, "Keymap and Vim mode"): a pure state machine over the
// draft text and the cursor offset. The keyboard hook feeds it keys while Vim mode is on and applies
// the returned text and cursor to the prompt editor; keys it does not consume go on as usual.
import {
  clampNormal,
  deleteLines,
  findMatch,
  firstNonBlank,
  lineEndAt,
  lineStartAt,
  isTextObjectKey,
  matchingBracket,
  operatorRange,
  printable,
  remove,
  textObjectRange,
  verticalMove,
  wordBackward,
  wordEnd,
  wordForward,
  type Edit,
  type TuiVimKey,
} from "./app-vim-text.js";

export type { TuiVimKey } from "./app-vim-text.js";

export type TuiVimMode = "insert" | "normal" | "replace" | "search";

export interface TuiVimSnapshot {
  text: string;
  cursor: number;
}

export interface TuiVimSearch {
  direction: "forward" | "backward";
  pattern: string;
}

export interface TuiVimState {
  mode: TuiVimMode;
  /** A pending operator (`d`, `c`) waiting for its motion. */
  operator?: "d" | "c";
  /** `i` or `a` after an operator, waiting for its text object (`diw`, `ci"`). */
  objectPrefix?: "i" | "a";
  /** `r` waiting for its replacement character. */
  pendingReplace?: boolean;
  count: string;
  /** The last deleted text; ends with "\n" when it was whole lines. */
  register: string;
  /** Undo history, oldest first (at most TUI_VIM_UNDO_LIMIT entries). */
  undo: TuiVimSnapshot[];
  /** Redo history, newest undone change last. */
  redo: TuiVimSnapshot[];
  /** The draft before the current insert or replace session: one undo step when it ends. */
  insertStart?: TuiVimSnapshot;
  /** The keys of the normal-mode command being typed (count, operator, `r`), for `.`. */
  command: string[];
  /** The keys of the change being recorded while in insert or replace mode. */
  recording?: string[];
  /** The keys `.` repeats. */
  lastChange?: string[];
  /** Replace mode: the characters overwritten so far ("" for an appended one), for Backspace. */
  replaced?: string[];
  /** Search mode: the pattern being typed after `/` or `?`. */
  search?: { direction: TuiVimSearch["direction"]; query: string };
  lastSearch?: TuiVimSearch;
}

export interface TuiVimResult {
  state: TuiVimState;
  text: string;
  cursor: number;
  consumed: boolean;
  action?: "submit" | "historyPrevious" | "historyNext";
  /** A short status for the user ("Pattern not found: foo"). */
  message?: string;
}

export const TUI_VIM_UNDO_LIMIT = 100;

export const INITIAL_TUI_VIM_STATE: TuiVimState = {
  mode: "insert",
  count: "",
  register: "",
  undo: [],
  redo: [],
  command: [],
};

const ESCAPE_TOKEN = "<Esc>";
const BACKSPACE_TOKEN = "<BS>";

const isEscape = (key: TuiVimKey) => key.name === "escape" && !key.ctrl && !key.meta && !key.shift;
const isBackspace = (key: TuiVimKey) => key.name === "backspace" && !key.ctrl && !key.meta;
const isEnter = (key: TuiVimKey) => key.name === "return" || key.name === "linefeed" || key.name === "enter";

function pushUndo(state: TuiVimState, snapshot: TuiVimSnapshot): Pick<TuiVimState, "undo" | "redo"> {
  return { undo: [...(state.undo ?? []), snapshot].slice(-TUI_VIM_UNDO_LIMIT), redo: [] };
}

function tokenKey(token: string): TuiVimKey {
  if (token === ESCAPE_TOKEN) return { name: "escape", ctrl: false, meta: false, shift: false };
  if (token === BACKSPACE_TOKEN) return { name: "backspace", ctrl: false, meta: false, shift: false };
  return { name: token.toLowerCase(), ctrl: false, meta: false, shift: token !== token.toLowerCase(), sequence: token };
}

/** Leaves insert or replace mode: one undo step for the whole session, and the change `.` repeats. */
function finishInsert(state: TuiVimState, input: Edit): TuiVimResult {
  const cursor = input.cursor > lineStartAt(input.text, input.cursor) ? input.cursor - 1 : input.cursor;
  const start = state.insertStart;
  const history = start && start.text !== input.text ? pushUndo(state, start) : {};
  return {
    state: {
      ...state,
      ...history,
      mode: "normal",
      count: "",
      command: [],
      insertStart: undefined,
      replaced: undefined,
      recording: undefined,
      ...(state.recording ? { lastChange: [...state.recording, ESCAPE_TOKEN] } : {}),
    },
    text: input.text,
    cursor,
    consumed: true,
  };
}

function insertKey(state: TuiVimState, input: Edit, key: TuiVimKey, replay: boolean): TuiVimResult {
  if (isEscape(key)) return finishInsert(state, input);
  const char = printable(key);
  const token = char ?? (isBackspace(key) ? BACKSPACE_TOKEN : undefined);
  const recording = state.recording && token ? [...state.recording, token] : state.recording;
  const next = recording === state.recording ? state : { ...state, recording };
  if (!replay) return { state: next, ...input, consumed: false };
  // `.` replays the typed text without an editor: the state machine applies it itself.
  if (char !== undefined) {
    return { state: next, text: input.text.slice(0, input.cursor) + char + input.text.slice(input.cursor), cursor: input.cursor + 1, consumed: true };
  }
  if (token === BACKSPACE_TOKEN && input.cursor > 0) {
    return { state: next, text: input.text.slice(0, input.cursor - 1) + input.text.slice(input.cursor), cursor: input.cursor - 1, consumed: true };
  }
  return { state: next, ...input, consumed: true };
}

function replaceKey(state: TuiVimState, input: Edit, key: TuiVimKey): TuiVimResult {
  if (isEscape(key)) return finishInsert(state, input);
  const { text, cursor } = input;
  const replaced = state.replaced ?? [];
  if (isBackspace(key)) {
    const recording = state.recording ? [...state.recording, BACKSPACE_TOKEN] : undefined;
    if (replaced.length === 0) return { state: { ...state, recording }, text, cursor: Math.max(lineStartAt(text, cursor), cursor - 1), consumed: true };
    const original = replaced[replaced.length - 1]!;
    const at = cursor - 1;
    const restored = original === "" ? text.slice(0, at) + text.slice(cursor) : text.slice(0, at) + original + text.slice(cursor);
    return { state: { ...state, recording, replaced: replaced.slice(0, -1) }, text: restored, cursor: at, consumed: true };
  }
  const char = printable(key);
  if (char === undefined) return { state, ...input, consumed: false };
  const atLineEnd = cursor >= lineEndAt(text, cursor);
  const original = atLineEnd ? "" : text[cursor]!;
  const nextText = text.slice(0, cursor) + char + text.slice(atLineEnd ? cursor : cursor + 1);
  return {
    state: { ...state, replaced: [...replaced, original], ...(state.recording ? { recording: [...state.recording, char] } : {}) },
    text: nextText,
    cursor: cursor + 1,
    consumed: true,
  };
}

function runSearch(state: TuiVimState, input: Edit, search: TuiVimSearch, reverse = false): TuiVimResult {
  const direction = reverse ? (search.direction === "forward" ? "backward" : "forward") : search.direction;
  const match = findMatch(input.text, input.cursor, search.pattern, direction);
  const next: TuiVimState = { ...state, mode: "normal", search: undefined, count: "", command: [], lastSearch: search };
  if (match === undefined) return { state: next, ...input, consumed: true, message: `Pattern not found: ${search.pattern}` };
  return { state: next, text: input.text, cursor: clampNormal(input.text, match), consumed: true };
}

function searchKey(state: TuiVimState, input: Edit, key: TuiVimKey): TuiVimResult {
  const search = state.search ?? { direction: "forward" as const, query: "" };
  const cancel = (): TuiVimResult => ({ state: { ...state, mode: "normal", search: undefined }, ...input, consumed: true });
  if (key.name === "escape") return cancel();
  if (isEnter(key)) {
    const pattern = search.query || state.lastSearch?.pattern;
    if (!pattern) return cancel();
    return runSearch(state, input, { direction: search.direction, pattern });
  }
  if (isBackspace(key)) {
    if (!search.query) return cancel();
    return { state: { ...state, search: { ...search, query: search.query.slice(0, -1) } }, ...input, consumed: true };
  }
  const char = printable(key);
  if (char === undefined) return { state, ...input, consumed: true };
  return { state: { ...state, search: { ...search, query: `${search.query}${char}`.slice(0, 200) } }, ...input, consumed: true };
}

/** `.`: replays the last change `times` times as one undo step. */
function repeatLastChange(state: TuiVimState, input: Edit, times: number): TuiVimResult {
  const tokens = state.lastChange;
  const reset: TuiVimState = { ...state, operator: undefined, pendingReplace: undefined, count: "", command: [] };
  if (!tokens?.length) return { state: reset, ...input, consumed: true };
  let current: TuiVimState = reset;
  let edit: Edit = input;
  for (let round = 0; round < times; round += 1) {
    for (const token of tokens) {
      const result = handleKey(current, edit, tokenKey(token), true);
      current = result.state;
      edit = { text: result.text, cursor: result.cursor };
    }
  }
  const history = edit.text !== input.text ? pushUndo(state, input) : { undo: state.undo, redo: state.redo };
  return {
    state: { ...current, ...history, mode: "normal", command: [], count: "", lastChange: tokens },
    text: edit.text,
    cursor: clampNormal(edit.text, edit.cursor),
    consumed: true,
  };
}

function normalKey(state: TuiVimState, input: Edit, key: TuiVimKey): TuiVimResult {
  const pass = (next: TuiVimState = state): TuiVimResult => ({ state: next, ...input, consumed: false });
  const reset: TuiVimState = { ...state, operator: undefined, objectPrefix: undefined, pendingReplace: undefined, count: "", command: [] };
  const { text, cursor } = input;
  if (key.name === "escape") return pass(reset);
  if (key.ctrl && !key.meta && key.name === "r") {
    const redo = state.redo ?? [];
    const target = redo[redo.length - 1];
    if (!target) return { state: reset, ...input, consumed: true, message: "Already at the newest change." };
    return {
      state: { ...reset, undo: [...(state.undo ?? []), { text, cursor }].slice(-TUI_VIM_UNDO_LIMIT), redo: redo.slice(0, -1) },
      text: target.text,
      cursor: clampNormal(target.text, target.cursor),
      consumed: true,
    };
  }
  if (key.ctrl || key.meta) return pass(reset);
  if (isEnter(key)) return { state: reset, ...input, consumed: true, action: "submit" };
  const char = printable(key);
  if (char === undefined) return pass(reset);
  const command = [...(state.command ?? []), char];

  const done = (edit: Edit, next: Partial<TuiVimState> = {}, changed = false): TuiVimResult => {
    const mode = next.mode ?? "normal";
    const entersInsert = mode === "insert" || mode === "replace";
    const history = changed && !entersInsert ? pushUndo(state, { text, cursor }) : {};
    return {
      state: {
        ...reset,
        ...history,
        ...next,
        mode,
        ...(entersInsert ? { insertStart: { text, cursor }, recording: command } : {}),
        ...(changed && !entersInsert ? { lastChange: command } : {}),
      },
      text: edit.text,
      cursor: mode === "normal" ? clampNormal(edit.text, edit.cursor) : edit.cursor,
      consumed: true,
    };
  };
  const count = Math.max(1, Number(state.count || "1"));

  if (state.pendingReplace) {
    const end = cursor + count;
    if (text.length === 0 || end > lineEndAt(text, cursor)) return { state: reset, ...input, consumed: true };
    return done({ text: text.slice(0, cursor) + char.repeat(count) + text.slice(end), cursor: end - 1 }, {}, true);
  }
  if (/[1-9]/u.test(char) || (char === "0" && state.count !== "")) {
    return { state: { ...state, count: `${state.count}${char}`.slice(0, 4), command }, ...input, consumed: true };
  }

  if (state.operator) {
    const operator = state.operator;
    if (state.objectPrefix) {
      const range = isTextObjectKey(char) ? textObjectRange(text, cursor, state.objectPrefix, char) : undefined;
      if (!range) return { state: reset, ...input, consumed: true };
      const edit = remove(text, range[0], range[1]);
      return done(edit, { register: edit.removed, ...(operator === "c" ? { mode: "insert" as const } : {}) }, true);
    }
    if (char === "i" || char === "a") {
      return { state: { ...state, objectPrefix: char, command }, ...input, consumed: true };
    }
    if (char === operator) {
      if (operator === "d") {
        const edit = deleteLines(text, cursor, count);
        return done(edit, { register: edit.removed }, true);
      }
      const edit = remove(text, lineStartAt(text, cursor), lineEndAt(text, cursor));
      return done(edit, { mode: "insert", register: edit.removed }, true);
    }
    const range = operatorRange(text, cursor, operator === "c" && char === "w" ? "e" : char, count);
    if (!range) return { state: reset, ...input, consumed: true };
    const edit = remove(text, range[0], range[1]);
    return done(edit, { register: edit.removed, ...(operator === "c" ? { mode: "insert" as const } : {}) }, true);
  }

  switch (char) {
    case "h":
      return done({ text, cursor: Math.max(lineStartAt(text, cursor), cursor - count) });
    case "l":
      return done({ text, cursor: Math.min(lineEndAt(text, cursor) - 1, cursor + count) });
    case "0":
      return done({ text, cursor: lineStartAt(text, cursor) });
    case "^":
      return done({ text, cursor: firstNonBlank(text, cursor) });
    case "$":
      return done({ text, cursor: lineEndAt(text, cursor) - 1 });
    case "%": {
      const match = matchingBracket(text, cursor);
      return done({ text, cursor: match ?? cursor });
    }
    case "w":
    case "b":
    case "e": {
      let next = cursor;
      for (let step = 0; step < count; step += 1) {
        next = char === "w" ? wordForward(text, next) : char === "b" ? wordBackward(text, next) : wordEnd(text, next);
      }
      return done({ text, cursor: Math.min(next, Math.max(0, text.length - 1)) });
    }
    case "j":
    case "k": {
      let next: number | undefined = cursor;
      for (let step = 0; step < count && next !== undefined; step += 1) next = verticalMove(text, next, char === "j" ? 1 : -1);
      if (next === undefined) {
        return { state: reset, ...input, consumed: true, action: char === "j" ? "historyNext" : "historyPrevious" };
      }
      return done({ text, cursor: next });
    }
    case "i":
      return done({ text, cursor }, { mode: "insert" });
    case "a":
      return done({ text, cursor: Math.min(lineEndAt(text, cursor), cursor + (text.length > 0 ? 1 : 0)) }, { mode: "insert" });
    case "I":
      return done({ text, cursor: firstNonBlank(text, cursor) }, { mode: "insert" });
    case "A":
      return done({ text, cursor: lineEndAt(text, cursor) }, { mode: "insert" });
    case "o": {
      const end = lineEndAt(text, cursor);
      return done({ text: `${text.slice(0, end)}\n${text.slice(end)}`, cursor: end + 1 }, { mode: "insert" }, true);
    }
    case "O": {
      const start = lineStartAt(text, cursor);
      return done({ text: `${text.slice(0, start)}\n${text.slice(start)}`, cursor: start }, { mode: "insert" }, true);
    }
    case "R":
      return done({ text, cursor }, { mode: "replace", replaced: [] });
    case "r":
      return { state: { ...state, pendingReplace: true, command }, ...input, consumed: true };
    case "x": {
      if (text.length === 0) return done({ text, cursor });
      const edit = remove(text, cursor, Math.min(lineEndAt(text, cursor), cursor + count));
      return done(edit, { register: edit.removed }, edit.removed.length > 0);
    }
    case "D":
    case "C": {
      const edit = remove(text, cursor, lineEndAt(text, cursor));
      return done(edit, { register: edit.removed, ...(char === "C" ? { mode: "insert" as const } : {}) }, true);
    }
    case "d":
    case "c":
      return { state: { ...state, operator: char, command }, ...input, consumed: true };
    case "p": {
      if (!state.register) return done({ text, cursor });
      if (state.register.endsWith("\n")) {
        const end = lineEndAt(text, cursor);
        const body = state.register.slice(0, -1);
        const insertion = text.length === 0 ? body : `\n${body}`;
        return done({ text: text.slice(0, end) + insertion + text.slice(end), cursor: end + (text.length === 0 ? 0 : 1) }, {}, true);
      }
      const at = text.length === 0 ? 0 : cursor + 1;
      return done({ text: text.slice(0, at) + state.register + text.slice(at), cursor: at + state.register.length - 1 }, {}, true);
    }
    case "u": {
      const undo = state.undo ?? [];
      const target = undo[undo.length - 1];
      if (!target) return { state: reset, ...input, consumed: true, message: "Already at the oldest change." };
      return {
        state: { ...reset, undo: undo.slice(0, -1), redo: [...(state.redo ?? []), { text, cursor }].slice(-TUI_VIM_UNDO_LIMIT) },
        text: target.text,
        cursor: clampNormal(target.text, target.cursor),
        consumed: true,
      };
    }
    case ".":
      return repeatLastChange(state, input, count);
    case "/":
    case "?":
      return { state: { ...reset, mode: "search", search: { direction: char === "/" ? "forward" : "backward", query: "" } }, ...input, consumed: true };
    case "n":
    case "N":
      if (!state.lastSearch) return { state: reset, ...input, consumed: true, message: "No previous search." };
      return runSearch(reset, input, state.lastSearch, char === "N");
    default:
      return { state: reset, ...input, consumed: true };
  }
}

function handleKey(state: TuiVimState, input: Edit, key: TuiVimKey, replay: boolean): TuiVimResult {
  switch (state.mode) {
    case "insert":
      return insertKey(state, input, key, replay);
    case "replace":
      return replaceKey(state, input, key);
    case "search":
      return searchKey(state, input, key);
    default:
      return normalKey(state, input, key);
  }
}

export function tuiVimHandleKey(state: TuiVimState, input: Edit, key: TuiVimKey): TuiVimResult {
  return handleKey(state, input, key, false);
}

/** The input title's mode label: "INSERT", "NORMAL", "REPLACE" or the search being typed ("/foo"). */
export function tuiVimModeLabel(state: TuiVimState): string {
  if (state.mode === "search") return `${state.search?.direction === "backward" ? "?" : "/"}${state.search?.query ?? ""}`;
  return state.mode.toUpperCase();
}

/** Turns Vim mode on or off; turning it off always returns to insert mode. */
export function setTuiVimEnabled(state: TuiVimState, enabled: boolean): TuiVimState {
  return enabled ? state : { ...INITIAL_TUI_VIM_STATE, register: state.register };
}
