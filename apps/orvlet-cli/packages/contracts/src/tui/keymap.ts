// Keymap for the terminal UI (specs/tui.md, "Keymap and Vim mode"): key specs, defaults, conflict
// and reserved-key checks, and matching a key event against an action. Pure; the CLI reads the file.
// Shared by the TUI and the CLI's preference commands (leader-key conflicts, specs/tui-v508-terminal-additions.md).

export const TUI_KEYMAP_ACTIONS = [
  "submit",
  "newline",
  "clearDraft",
  "copySelection",
  "pasteImage",
  "switchMode",
  "toggleVim",
  "searchTranscript",
  "searchHistory",
  "toggleRaw",
  // specs/tui-v537-cli-refresh.md (row 1851): a short list of recently used models.
  "recentModels",
  // specs/tui-v537-cli-refresh.md (row 1917): suspend to the shell; `fg` restores the screen.
  "suspend",
  // specs/tui-v537-cli-refresh.md (row 1933): edit the draft in $VISUAL / $EDITOR.
  "editExternally",
] as const;
export type TuiKeymapAction = (typeof TUI_KEYMAP_ACTIONS)[number];

export interface TuiKeySpec {
  name: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export type TuiKeymap = Readonly<Record<TuiKeymapAction, readonly TuiKeySpec[]>>;

/** The minimal key fields the matcher reads (OpenTUI's KeyEvent has them). */
export interface TuiKeyLike {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  option?: boolean;
  raw?: string;
}

export const DEFAULT_TUI_KEY_SPECS: Readonly<Record<TuiKeymapAction, readonly string[]>> = {
  submit: ["enter"],
  newline: ["shift+enter"],
  clearDraft: ["ctrl+u"],
  copySelection: ["ctrl+y"],
  pasteImage: ["ctrl+v", "alt+v"],
  switchMode: ["shift+tab"],
  toggleVim: [],
  searchTranscript: ["ctrl+f"],
  // specs/tui-v508-terminal-additions.md: prompt-history search and raw scrollback.
  searchHistory: ["ctrl+r"],
  toggleRaw: [],
  recentModels: ["alt+m"],
  suspend: ["ctrl+z"],
  editExternally: ["ctrl+g"],
};

/** Keys the TUI keeps for itself: Ctrl-C clears and exits, Escape interrupts. */
export const RESERVED_TUI_KEYS = ["ctrl+c", "escape"] as const;

const NAMED_KEYS = new Set([
  "enter",
  "tab",
  "escape",
  "space",
  "backspace",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
]);

export function parseTuiKeySpec(text: string): TuiKeySpec | undefined {
  const parts = text.trim().toLowerCase().split("+").filter(Boolean);
  const name = parts.pop();
  if (!name || !(NAMED_KEYS.has(name) || /^[a-z0-9]$/u.test(name))) return undefined;
  const spec: TuiKeySpec = { name, ctrl: false, alt: false, shift: false };
  for (const modifier of parts) {
    if (modifier === "ctrl") spec.ctrl = true;
    else if (modifier === "alt" || modifier === "meta" || modifier === "option") spec.alt = true;
    else if (modifier === "shift") spec.shift = true;
    else return undefined;
  }
  return spec;
}

export function formatTuiKeySpec(spec: TuiKeySpec): string {
  return [spec.ctrl ? "ctrl" : "", spec.alt ? "alt" : "", spec.shift ? "shift" : "", spec.name]
    .filter(Boolean)
    .join("+");
}

function specsFor(texts: readonly string[]): TuiKeySpec[] {
  return texts.map((text) => parseTuiKeySpec(text)).filter((spec): spec is TuiKeySpec => spec !== undefined);
}

export const DEFAULT_TUI_KEYMAP: TuiKeymap = Object.fromEntries(
  TUI_KEYMAP_ACTIONS.map((action) => [action, specsFor(DEFAULT_TUI_KEY_SPECS[action])]),
) as unknown as TuiKeymap;

export interface ResolvedTuiKeymap {
  keymap: TuiKeymap;
  /** Why the file's keymap was not used (the defaults were). */
  problem?: string;
}

/** Applies the file's overrides; any problem means the whole default keymap is used. */
export function resolveTuiKeymap(overrides: Readonly<Record<string, readonly string[]>> | undefined): ResolvedTuiKeymap {
  if (!overrides || Object.keys(overrides).length === 0) return { keymap: DEFAULT_TUI_KEYMAP };
  const texts: Record<TuiKeymapAction, readonly string[]> = { ...DEFAULT_TUI_KEY_SPECS };
  for (const [action, specs] of Object.entries(overrides)) {
    if (!(TUI_KEYMAP_ACTIONS as readonly string[]).includes(action)) {
      return { keymap: DEFAULT_TUI_KEYMAP, problem: `Unknown keymap action: ${action}; using the default keys.` };
    }
    texts[action as TuiKeymapAction] = specs;
  }
  const owner = new Map<string, TuiKeymapAction>();
  const keymap = {} as Record<TuiKeymapAction, TuiKeySpec[]>;
  for (const action of TUI_KEYMAP_ACTIONS) {
    keymap[action] = [];
    for (const text of texts[action]) {
      const spec = parseTuiKeySpec(text);
      if (!spec) return { keymap: DEFAULT_TUI_KEYMAP, problem: `Unknown key “${text}” for ${action}; using the default keys.` };
      const key = formatTuiKeySpec(spec);
      if ((RESERVED_TUI_KEYS as readonly string[]).includes(key)) {
        return { keymap: DEFAULT_TUI_KEYMAP, problem: `${key} is reserved and cannot be bound to ${action}; using the default keys.` };
      }
      const other = owner.get(key);
      if (other && other !== action) {
        return {
          keymap: DEFAULT_TUI_KEYMAP,
          problem: `Keymap conflict: ${key} is bound to ${other} and ${action}; using the default keys.`,
        };
      }
      owner.set(key, action);
      keymap[action].push(spec);
    }
  }
  return { keymap };
}

function keyNameMatches(spec: TuiKeySpec, key: TuiKeyLike): boolean {
  if (spec.name === "enter") return key.name === "return" || key.name === "linefeed" || key.name === "enter";
  if (spec.name === "space") return key.name === "space" || key.name === " ";
  return key.name === spec.name;
}

export function keyMatchesSpec(spec: TuiKeySpec, key: TuiKeyLike): boolean {
  return (
    keyNameMatches(spec, key) &&
    spec.ctrl === key.ctrl &&
    spec.shift === key.shift &&
    spec.alt === (key.meta || key.option === true)
  );
}

export function keyMatchesAction(keymap: TuiKeymap, action: TuiKeymapAction, key: TuiKeyLike): boolean {
  if (keymap[action].some((spec) => keyMatchesSpec(spec, key))) return true;
  // Some terminals deliver Ctrl-V only as the raw SYN byte.
  return action === "pasteImage" && key.raw === "\x16" && keymap.pasteImage.some((spec) => spec.ctrl && spec.name === "v");
}

/** OpenTUI textarea bindings for submit and newline. */
export function textareaKeyBindings(
  keymap: TuiKeymap,
): Array<{ name: string; ctrl?: boolean; shift?: boolean; meta?: boolean; action: "submit" | "newline" }> {
  const bindings: Array<{ name: string; ctrl?: boolean; shift?: boolean; meta?: boolean; action: "submit" | "newline" }> = [];
  for (const action of ["submit", "newline"] as const) {
    for (const spec of keymap[action]) {
      const names = spec.name === "enter" ? ["return", "linefeed"] : [spec.name];
      for (const name of names) {
        bindings.push({
          name,
          ...(spec.ctrl ? { ctrl: true } : {}),
          ...(spec.shift ? { shift: true } : {}),
          ...(spec.alt ? { meta: true } : {}),
          action,
        });
      }
    }
  }
  return bindings;
}
