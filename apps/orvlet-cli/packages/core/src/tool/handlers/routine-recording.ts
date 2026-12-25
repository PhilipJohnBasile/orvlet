// Routine recording (specs/routines.md, "Typed text is not saved unless the user keeps it"): turns a
// transcript into routine steps. Fail-safe: every typed Computer Use value (text, a key that
// produces a character) and every unsafe literal of a browser cell is withheld by default; a value is kept
// only when the user asked to keep that step and nothing suggests it could be a password or secret.
import type { MessageWithParts } from "@orvlet/contracts";
import { redactChronicleText } from "@orvlet/shared/chronicle";
import { classifyLiterals, CREDENTIAL_WORD, type LiteralNote } from "./routine-literals.js";

export const BROWSER_TOOLS: ReadonlySet<string> = new Set(["mcp__node_repl__js", "js"]);
const COMPUTER_USE_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "computer_use_open_app",
  "computer_use_click",
  "computer_use_type_text",
  "computer_use_press_key",
  "computer_use_scroll",
  "computer_use_drag",
  "computer_use_wait",
  "computer_use_move_to_display",
  "computer_use_set_full_screen",
  "computer_use_select_menu_item",
  "computer_use_batch",
  "computer_use_clipboard_write",
]);

/** Tools whose calls are recorded and replayed. */
export function isRoutineReplayableTool(name: string): boolean {
  return BROWSER_TOOLS.has(name) || COMPUTER_USE_ACTION_TOOLS.has(name);
}

export interface RoutineStep {
  tool: string;
  input: Record<string, unknown>;
  /** Saved without its value (typed text, a typed key, typing browser code, a secret): never replayed. */
  needsUserInput?: boolean;
  /** Why the value was not saved. */
  withheld?: string;
  /** Browser steps: which literals were kept, redacted or withheld (values only for kept ones). */
  literals?: LiteralNote[];
}

export interface RoutineRecording {
  steps: RoutineStep[];
  /** 1-based recorded step numbers whose value was kept at the user's request. */
  kept: number[];
  /** Keeps that were refused, with the reason. */
  refused: Array<{ step: number; reason: string }>;
}

const SECURE_FIELD = /SecureTextField/u;
const NAMED_KEYS = new Set([
  "enter",
  "return",
  "tab",
  "escape",
  "esc",
  "backspace",
  "delete",
  "forwarddelete",
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
const SHORTCUT_MODIFIERS = new Set(["cmd", "command", "meta", "ctrl", "control", "alt", "option", "opt", "super", "controlormeta"]);

/** Whether a key press produces a character (so it is typing): one character alone or with Shift, or an unknown key. */
export function keyTypesText(key: string): boolean {
  const parts = key.split("+").map((part) => part.trim().toLowerCase().replace(/[\s_-]/gu, ""));
  const last = parts.pop() ?? "";
  if (parts.some((modifier) => SHORTCUT_MODIFIERS.has(modifier))) return false;
  if (NAMED_KEYS.has(last) || /^f(?:[1-9]|1\d|2[0-4])$/u.test(last)) return false;
  return true;
}

function looksSecret(value: unknown): boolean {
  // A secret is found when the shared redactor adds a marker (it also normalizes some spacing).
  return typeof value === "string" && redactChronicleText(value).split("[redacted]").length > value.split("[redacted]").length;
}

/** Removes secret-shaped values from every string of an input; true when anything changed. */
/**
 * Replaces secret-shaped values in every string of an input. `sanitized` are texts the recorder
 * already made safe (navigation URLs with token values redacted); they are not checked again, since
 * the general secret shapes also match ordinary query strings.
 */
function redactSecrets(value: unknown, sanitized: readonly string[] = []): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    let checked = value;
    for (const text of sanitized) checked = checked.split(text).join("");
    // Only a redaction that adds a marker counts; the shared redactor also normalizes some spacing.
    const markers = (text: string) => text.split("[redacted]").length;
    if (markers(redactChronicleText(checked)) === markers(checked)) return { value, changed: false };
    const redacted = redactChronicleText(value);
    return { value: redacted, changed: redacted !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = redactSecrets(item, sanitized);
      changed ||= next.changed;
      return next.value;
    });
    return { value: items, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const next = redactSecrets(item, sanitized);
      changed ||= next.changed;
      return [key, next.value] as const;
    });
    return { value: Object.fromEntries(entries), changed };
  }
  return { value, changed: false };
}

function appKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/\.app$/u, "") : "";
}

/** The app names a state answers to: the name used in the call, and the name and bundle id of its `App:` line. */
function stateKeys(requested: unknown, output: string): string[] {
  const keys = [appKey(requested)];
  const header = /^App: (.+?)(?: \(([^()]+)\))?$/mu.exec(output);
  if (header) keys.push(appKey(header[1]), appKey(header[2]));
  return keys.filter(Boolean);
}

interface Typed {
  /** The step with the typed values removed. */
  withheld: RoutineStep;
  /** Nothing was withheld (a browser cell whose literals are all safe): saved as is, nothing to keep. */
  plain?: boolean;
  /** Texts already made safe (navigation URLs), skipped by the general secret check. */
  sanitized?: string[];
  /** Whether keeping the value is refused, and why. */
  refuseKeep?: string;
}

/** An app state and whether no Computer Use action happened since it was read. */
interface AppState {
  output: string;
  fresh: boolean;
}

const STALE_STATE = "no app state of this window was read after the last click, key or other action";

interface Neighbours {
  previousBrowserCode: string;
  nextBrowserCode: string;
}

/** Typed values of one call; null when the call types nothing. */
function typedValues(tool: string, input: Record<string, unknown>, states: ReadonlyMap<string, AppState>, around: Neighbours): Typed | null {
  const computerUseRefusal = (focusMovedInBatch = false): string | undefined => {
    const state = states.get(appKey(input["app"]));
    if (state === undefined || !state.fresh) return STALE_STATE;
    if (focusMovedInBatch) return "an action before the typing in this batch moves focus";
    return SECURE_FIELD.test(state.output) ? "the window has a password field" : undefined;
  };
  const withhold = (reason: string, fields: string[], refuseKeep: string | undefined): Typed => {
    const next = { ...input };
    for (const field of fields) delete next[field];
    return { withheld: { tool, input: next, needsUserInput: true, withheld: reason }, ...(refuseKeep ? { refuseKeep } : {}) };
  };
  if (tool === "computer_use_type_text" || tool === "computer_use_clipboard_write") {
    return withhold("typed text", ["text"], computerUseRefusal() ?? (looksSecret(input["text"]) ? "the text looks like a secret" : undefined));
  }
  if (tool === "computer_use_press_key") {
    return typeof input["key"] === "string" && keyTypesText(input["key"]) ? withhold("a typed key", ["key"], computerUseRefusal()) : null;
  }
  if (tool === "computer_use_batch" && Array.isArray(input["actions"])) {
    let typed = false;
    let secret = false;
    let moved = false;
    let movedBeforeTyping = false;
    const actions = (input["actions"] as Array<Record<string, unknown>>).map((action) => {
      const typesText = action["action"] === "type_text";
      const typesKey = action["action"] === "press_key" && typeof action["key"] === "string" && keyTypesText(action["key"]);
      if (typesText || typesKey) {
        typed = true;
        movedBeforeTyping ||= moved;
        secret ||= typesText && looksSecret(action["text"]);
        const { text: _text, key: _key, ...rest } = action;
        return rest;
      }
      if (action["action"] !== "wait") moved = true;
      return action;
    });
    if (!typed) return null;
    const refuseKeep = computerUseRefusal(movedBeforeTyping) ?? (secret ? "the text looks like a secret" : undefined);
    return {
      withheld: { tool, input: { ...input, actions }, needsUserInput: true, withheld: "typed text" },
      ...(refuseKeep ? { refuseKeep } : {}),
    };
  }
  if (BROWSER_TOOLS.has(tool) && typeof input["code"] === "string") {
    const code = input["code"];
    const classified = classifyLiterals(code);
    // The model's label for the cell is a string like any other: it is not saved. Replay does not need it.
    const { title, ...rest } = input;
    const notes = typeof title === "string" && title.trim() ? [...classified.notes, { status: "withheld" as const, text: "the step's title" }] : classified.notes;
    const literals = notes.length > 0 ? { literals: notes } : {};
    if (classified.withheld === 0 && classified.redacted === 0) {
      return { withheld: { tool, input: { ...rest, code: classified.code }, ...literals }, plain: true, sanitized: classified.urls };
    }
    const refuseKeep = CREDENTIAL_WORD.test(code)
      ? "the code mentions a password, login or secret"
      : CREDENTIAL_WORD.test(around.previousBrowserCode) || CREDENTIAL_WORD.test(around.nextBrowserCode)
        ? "a neighbouring browser step mentions a password, login or secret"
        : looksSecret(code)
          ? "the code contains a secret"
          : undefined;
    return {
      withheld: { tool, input: { ...rest, code: classified.code }, needsUserInput: true, withheld: "browser code with values", ...literals },
      sanitized: classified.urls,
      ...(refuseKeep ? { refuseKeep } : {}),
    };
  }
  return null;
}

/**
 * The successful replayable calls of a transcript, in order (main-agent parts only), with every
 * typed value and browser literal withheld unless its recorded step number is in `keep` and keeping
 * it is safe.
 */
export function recordRoutine(messages: readonly MessageWithParts[], keep: ReadonlySet<number> = new Set()): RoutineRecording {
  const calls: Array<{ tool: string; input: Record<string, unknown>; output: string }> = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue;
      if (part.state.metadata?.["isError"] === true) continue;
      if (part.tool !== "computer_use_get_app_state" && !isRoutineReplayableTool(part.tool)) continue;
      calls.push({ tool: part.tool, input: part.state.input, output: part.state.output });
    }
  }
  const browserCodes = calls.filter((call) => BROWSER_TOOLS.has(call.tool)).map((call) => (typeof call.input["code"] === "string" ? call.input["code"] : ""));
  const steps: RoutineStep[] = [];
  const kept: number[] = [];
  const refused: Array<{ step: number; reason: string }> = [];
  const states = new Map<string, AppState>();
  let browserIndex = 0;
  for (const call of calls) {
    if (call.tool === "computer_use_get_app_state") {
      const state: AppState = { output: call.output, fresh: true };
      for (const key of stateKeys(call.input["app"], call.output)) states.set(key, state);
      continue;
    }
    const number = steps.length + 1;
    let step: RoutineStep = { tool: call.tool, input: structuredClone(call.input) };
    const isBrowser = BROWSER_TOOLS.has(call.tool);
    const around: Neighbours = {
      previousBrowserCode: browserCodes[browserIndex - 1] ?? "",
      nextBrowserCode: browserCodes[isBrowser ? browserIndex + 1 : browserIndex] ?? "",
    };
    const typed = typedValues(call.tool, step.input, states, around);
    if (typed?.plain) step = typed.withheld;
    else if (typed) {
      if (keep.has(number) && !typed.refuseKeep) kept.push(number);
      else {
        if (keep.has(number)) refused.push({ step: number, reason: typed.refuseKeep ?? "" });
        step = typed.withheld;
      }
    }
    // Navigation URLs were already checked part by part (ROUTINE_URL_RULES, the general secret check
    // included); the whole-text check below would also strip ordinary query strings, so it skips
    // them. A kept step has its original code, so only a step saved from the classified code skips.
    const redacted = redactSecrets(step.input, step.input === typed?.withheld.input ? (typed.sanitized ?? []) : []);
    if (redacted.changed) {
      step = { ...step, input: redacted.value as Record<string, unknown>, needsUserInput: true, withheld: step.withheld ?? "contained a secret" };
    }
    if (isBrowser) {
      delete step.input["title"];
      browserIndex += 1;
    }
    // Any Computer Use action may move focus, in any app: every state read before it is stale.
    else for (const state of states.values()) state.fresh = false;
    steps.push(step);
  }
  return { steps, kept, refused };
}

/** The recorded steps with every typed value withheld (nothing kept). */
export function collectRoutineSteps(messages: readonly MessageWithParts[]): RoutineStep[] {
  return recordRoutine(messages).steps;
}
