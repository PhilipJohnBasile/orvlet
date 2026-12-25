// Leader key (specs/tui-v508-terminal-additions.md, "Leader key"): the leader key spec, its second-key
// bindings, defaults and conflict checks against the resolved keymap. Pure; the CLI owns the file.
import type { TuiLeaderPreference } from "./preferences.js";
import {
  formatTuiKeySpec,
  keyMatchesSpec,
  parseTuiKeySpec,
  RESERVED_TUI_KEYS,
  TUI_KEYMAP_ACTIONS,
  type TuiKeyLike,
  type TuiKeymap,
  type TuiKeySpec,
} from "./keymap.js";

/** TUI actions a leader binding may run (everything else must be a `/command`). */
export const TUI_LEADER_ACTIONS = [
  "searchHistory",
  "searchTranscript",
  "toggleRaw",
  "toggleVim",
  "clearDraft",
  "copySelection",
  "pasteImage",
  "switchMode",
  // The former Ctrl+X sidebar prefix (B, M, A) lives on as leader bindings.
  "toggleSidebar",
  "toggleModifiedFiles",
  "toggleApis",
] as const;
export type TuiLeaderAction = (typeof TUI_LEADER_ACTIONS)[number];

export const DEFAULT_TUI_LEADER: TuiLeaderPreference = {
  key: "ctrl+x",
  bindings: {
    a: "toggleApis",
    b: "toggleSidebar",
    c: "/compact",
    f: "searchTranscript",
    h: "searchHistory",
    m: "toggleModifiedFiles",
    n: "/new",
    p: "/pets",
    r: "toggleRaw",
    v: "toggleVim",
  },
};

export type TuiLeaderTarget = { kind: "action"; action: TuiLeaderAction } | { kind: "command"; command: string };

export interface TuiLeaderBinding {
  key: string;
  target: TuiLeaderTarget;
  label: string;
}

export interface ResolvedTuiLeader {
  spec: TuiKeySpec;
  keyText: string;
  bindings: readonly TuiLeaderBinding[];
}

const LEADER_SECOND_KEY = /^[a-z0-9]$/u;
const LEADER_COMMAND = /^\/[a-z][a-z0-9-]*(?: [^\n]{0,200})?$/u;

const ACTION_LABELS: Readonly<Record<TuiLeaderAction, string>> = {
  searchHistory: "Search prompt history",
  searchTranscript: "Search transcript",
  toggleRaw: "Toggle raw scrollback",
  toggleVim: "Toggle Vim mode",
  clearDraft: "Clear the draft",
  copySelection: "Copy selection",
  pasteImage: "Paste image",
  switchMode: "Switch mode",
  toggleSidebar: "Show or hide the sidebar",
  toggleModifiedFiles: "Expand or collapse modified files",
  toggleApis: "Expand or collapse APIs",
};

/** A binding value, or a reason it is invalid (used by the CLI validator and the TUI). */
export function parseTuiLeaderTarget(value: string): TuiLeaderTarget | { problem: string } {
  const text = value.trim();
  if ((TUI_LEADER_ACTIONS as readonly string[]).includes(text)) {
    return { kind: "action", action: text as TuiLeaderAction };
  }
  if (LEADER_COMMAND.test(text)) return { kind: "command", command: text };
  return {
    problem: `“${value}” is neither a leader action (${TUI_LEADER_ACTIONS.join(", ")}) nor a /command`,
  };
}

export function isTuiLeaderSecondKey(key: string): boolean {
  return LEADER_SECOND_KEY.test(key);
}

/** Problem text for a binding map, or undefined when every entry is valid. */
export function tuiLeaderBindingsProblem(bindings: Readonly<Record<string, string>>): string | undefined {
  for (const [key, value] of Object.entries(bindings)) {
    if (!isTuiLeaderSecondKey(key)) return `Leader binding key “${key}” must be one lowercase letter or digit`;
    const target = parseTuiLeaderTarget(value);
    if ("problem" in target) return `Leader binding ${key}: ${target.problem}`;
  }
  return undefined;
}

/** The action that already owns `spec`, or the reserved key it equals. */
export function tuiLeaderKeyConflict(spec: TuiKeySpec, keymap: TuiKeymap): string | undefined {
  const text = formatTuiKeySpec(spec);
  if ((RESERVED_TUI_KEYS as readonly string[]).includes(text)) return "reserved";
  for (const action of TUI_KEYMAP_ACTIONS) {
    if (keymap[action].some((bound) => formatTuiKeySpec(bound) === text)) return action;
  }
  return undefined;
}

export function tuiLeaderConflictMessage(keyText: string, owner: string): string {
  return owner === "reserved"
    ? `Leader key ${keyText} is reserved; leader off.`
    : `Leader key ${keyText} is already bound to ${owner}; leader off.`;
}

/** Resolves the preference against the keymap; any conflict turns the leader off with a problem. */
export function resolveTuiLeader(
  preference: TuiLeaderPreference | undefined,
  keymap: TuiKeymap,
): { leader: ResolvedTuiLeader | null; problem?: string } {
  const value = preference ?? DEFAULT_TUI_LEADER;
  if (value.key === null) return { leader: null };
  const spec = parseTuiKeySpec(value.key);
  if (!spec) return { leader: null, problem: `Unknown leader key “${value.key}”; leader off.` };
  const keyText = formatTuiKeySpec(spec);
  const owner = tuiLeaderKeyConflict(spec, keymap);
  if (owner) return { leader: null, problem: tuiLeaderConflictMessage(keyText, owner) };
  const problem = tuiLeaderBindingsProblem(value.bindings);
  if (problem) return { leader: null, problem: `${problem}; leader off.` };
  const bindings = Object.entries(value.bindings)
    .map(([key, raw]): TuiLeaderBinding => {
      const target = parseTuiLeaderTarget(raw) as TuiLeaderTarget;
      return {
        key,
        target,
        label: target.kind === "action" ? ACTION_LABELS[target.action] : `Run ${target.command}`,
      };
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  return { leader: { spec, keyText, bindings } };
}

export function isTuiLeaderKey(leader: ResolvedTuiLeader | null, key: TuiKeyLike): boolean {
  return leader !== null && keyMatchesSpec(leader.spec, key);
}

/** The binding for a second key, ignoring modifiers other than none. */
export function findTuiLeaderBinding(
  leader: ResolvedTuiLeader,
  key: TuiKeyLike,
): TuiLeaderBinding | undefined {
  if (key.ctrl || key.meta || key.option) return undefined;
  const name = key.name.length === 1 ? key.name.toLowerCase() : key.name;
  return leader.bindings.find((binding) => binding.key === name);
}
