/**
 * Shortcut conflict strategy — a reserved-key blacklist, physical-key equivalence, occupancy checks and a confirmation before binding.
 *
 * Split out of bindings.ts along with the conflict strategy, since bindings.ts has a max-lines restriction:
 * key matching/recording/entry tables remain in bindings.ts; this module only answers "can this binding be placed".
 */
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from "@orvlet/shared";

import {
  isAppleKeyboardPlatform,
  type KeyboardShortcutPlatformInfo,
} from "../lib/keyboardShortcuts.js";
import { canonicalShortcutBindingKey, resolveEffectiveShortcutBindings } from "./bindings.js";

/**
 * Reserved-key blacklist: browser/editing native behaviors, update and dev tools, the whole function-key range,
 * and single keys with fixed component interactions. Comparison happens after normalization (for the canonical key see checkShortcutBindingConflict);
 * commands are bound by default and cannot use them (asserted by unit tests, limited to the global action scope).
 * Note: of Escape/Enter/Tab/Space/Backspace, only Enter is blacklisted (the composer action scope needs it),
 * and it is excluded from the global action scope's blacklist; Escape/Tab/Space/Backspace remain off the list.
 */
const RESERVED_BINDINGS: ReadonlySet<string> = new Set([
  // Editor native behaviors (the most commonly remapped key combinations). CmdOrCtrl+P is not
  // reserved: it is the spec'd quickOpenFile default (specs/quick-open-file-finder.md, row 2688)
  // and the application menu registers no Print role for it to shadow.
  ...["c", "v", "x", "z", "a", "y", "s", "l"].map((key) => `CmdOrCtrl+${key}`),
  "CmdOrCtrl+Shift+z",
  // Updating and development tools
  "CmdOrCtrl+r",
  "CmdOrCtrl+Shift+r",
  "CmdOrCtrl+Shift+i",
  "CmdOrCtrl+Shift+j",
  "CmdOrCtrl+Shift+c",
  // The full function ( F1-F12 Any combination of the combination)
  // F6 is the one bare function key left free: row 3146 binds it to "focus next area" (and Shift+F6 to the previous
  // area), the conventional pane-cycling pair; no browser or Electron role uses it in this app.
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`).filter((binding) => binding !== "F6"),
  // Ctrl+F6 / Ctrl+Shift+F6 are the conventional "next / previous pane" keys and the default of the side pane
  // group-cycling commands (row 2120); no Electron role or browser behavior uses them here, so they are the
  // one exception in the Ctrl+F range.
  ...Array.from({ length: 12 }, (_, index) => `CmdOrCtrl+F${index + 1}`).filter((binding) => binding !== "CmdOrCtrl+F6"),
  ...Array.from({ length: 12 }, (_, index) => `CmdOrCtrl+Shift+F${index + 1}`).filter(
    (binding) => binding !== "CmdOrCtrl+Shift+F6",
  ),
  // Single key to the direction (component fixed interaction)
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  // Enter: After the list is released global The area of action must be clearly blocked
  // (The dialog box confirmation key globalization will destroy all confirmation interactions; composer The area of action is not limited to this.
  "Enter",
  // Tab / Escape are valid keys only with a modifier (specs/task-quick-actions.md): bare Tab moves
  // focus and bare Escape dismisses dialogs, stops a run and clears selections.
  "Tab",
  "Escape",
]);

/**
 * macOS system menu role "minimize" has the fixed accelerator ⌘M (New Scene B):
 * the system menu consumes the key first, so binding it is a dead binding,
 * not occupied by any action-domain command. macOS only — on win/linux,
 * CmdOrCtrl+m is physically Ctrl+M (openModelMenu's default key), so it goes
 * to occupancy testing instead of staying blocked. After the toolbar's three
 * keys turned, this entry is the only macOS defense line.
 */
const MACOS_MENU_RESERVED_BINDINGS: ReadonlySet<string> = new Set(["CmdOrCtrl+m"]);

/**
 * Returns whether two bindings represent the same physical key combination on the active platform.
 * Any unparseable binding returns false.
 */
export function isSamePhysicalBinding(
  a: string,
  b: string,
  options?: { platformInfo?: KeyboardShortcutPlatformInfo },
): boolean {
  const isApple = isAppleKeyboardPlatform(options?.platformInfo);
  const keyA = canonicalShortcutBindingKey(a, isApple);
  const keyB = canonicalShortcutBindingKey(b, isApple);
  return keyA !== null && keyA === keyB;
}

/** Lazy canonical lookup sets for globally reserved bindings and macOS menu reservations. */
let reservedCanonicalKeysCache: {
  apple: ReadonlySet<string>;
  nonApple: ReadonlySet<string>;
  macosMenu: ReadonlySet<string>;
} | null = null;
function getReservedCanonicalKeys(): {
  apple: ReadonlySet<string>;
  nonApple: ReadonlySet<string>;
  macosMenu: ReadonlySet<string>;
} {
  if (reservedCanonicalKeysCache === null) {
    const apple = new Set<string>();
    const nonApple = new Set<string>();
    const macosMenu = new Set<string>();
    for (const binding of RESERVED_BINDINGS) {
      const appleKey = canonicalShortcutBindingKey(binding, true);
      if (appleKey !== null) {
        apple.add(appleKey);
      }
      const nonAppleKey = canonicalShortcutBindingKey(binding, false);
      if (nonAppleKey !== null) {
        nonApple.add(nonAppleKey);
      }
    }
    for (const binding of MACOS_MENU_RESERVED_BINDINGS) {
      const appleKey = canonicalShortcutBindingKey(binding, true);
      if (appleKey !== null) {
        macosMenu.add(appleKey);
      }
    }
    reservedCanonicalKeysCache = { apple, nonApple, macosMenu };
  }
  return reservedCanonicalKeysCache;
}

/** A reserved key (the global blacklist, or ⌘M on macOS) that no global binding may take. */
export function isReservedShortcutBinding(
  binding: string,
  options?: { platformInfo?: KeyboardShortcutPlatformInfo },
): boolean {
  const isApple = isAppleKeyboardPlatform(options?.platformInfo);
  const key = canonicalShortcutBindingKey(binding, isApple);
  if (key === null) return false;
  const reserved = getReservedCanonicalKeys();
  if (isApple && reserved.macosMenu.has(key)) return true;
  return reserved[isApple ? "apple" : "nonApple"].has(key);
}

export interface ShortcutBindingConflict {
  kind: "reserved" | "occupied";
  /** Command currently owning the binding when `kind === "occupied"`. */
  ownerCommandId?: ShortcutCommandId;
  binding: string;
}

/**
 * Checks whether binding `newBinding` to `commandId` is rejected as reserved or already occupied
 * by another command in the same scope. Comparison uses `canonicalShortcutBindingKey` so
 * platform-equivalent bindings cannot bypass conflict checks.
 */
export function checkShortcutBindingConflict(
  commandId: ShortcutCommandId,
  newBinding: string,
  overrides?: Record<string, readonly string[]>,
  options?: {
    menuChannelReserved?: boolean;
    /** Defaults to runtime `navigator`; pass explicitly in deterministic tests. */
    platformInfo?: KeyboardShortcutPlatformInfo;
  },
): ShortcutBindingConflict | null {
  const commandEntry = SHORTCUT_COMMANDS.find((entry) => entry.id === commandId);
  const commandScope = commandEntry?.scope ?? "global";
  const isApple = isAppleKeyboardPlatform(options?.platformInfo);
  const newKey = canonicalShortcutBindingKey(newBinding, isApple);
  // macOS system menu role:"minimize" consumes Cmd+M ahead of renderer dispatch in all scopes.
  if (isApple && newKey !== null && getReservedCanonicalKeys().macosMenu.has(newKey)) {
    return { kind: "reserved", binding: newBinding };
  }
  if (commandScope === "global") {
    if (newKey !== null && getReservedCanonicalKeys()[isApple ? "apple" : "nonApple"].has(newKey)) {
      // A command that never acts inside a text field (`skipInEditable`) may keep its own reserved
      // default (Cmd+Z / Cmd+Shift+Z for undo and redo of app actions): the field keeps the key for
      // text undo, the command takes it everywhere else. Every other command still cannot.
      const isOwnDefault =
        commandEntry?.skipInEditable === true &&
        commandEntry.defaultBindings.some(
          (binding) => canonicalShortcutBindingKey(binding, isApple) === newKey,
        );
      if (!isOwnDefault) return { kind: "reserved", binding: newBinding };
    }
  }
  const effective = resolveEffectiveShortcutBindings(overrides, options?.platformInfo);
  for (const entry of SHORTCUT_COMMANDS) {
    if (entry.id === commandId) {
      continue;
    }
    // Scope isolation: commands in different scopes do not conflict.
    if ((entry.scope ?? "global") !== commandScope) {
      continue;
    }
    for (const binding of effective[entry.id] ?? []) {
      const candidateKey = canonicalShortcutBindingKey(binding, isApple);
      if (newKey !== null && candidateKey === newKey) {
        if (options?.menuChannelReserved && entry.channel === "menu") {
          return { kind: "reserved", binding: newBinding };
        }
        return { kind: "occupied", ownerCommandId: entry.id, binding: newBinding };
      }
    }
  }
  return null;
}

/**
 * Reassigns `newBinding` to `commandId` after conflict confirmation and removes physically
 * equivalent bindings from any occupying command in the same scope.
 */
export function buildShortcutOverridesAfterSteal(
  overrides: Record<string, readonly string[]> | undefined,
  commandId: ShortcutCommandId,
  newBinding: string,
  options?: {
    platformInfo?: KeyboardShortcutPlatformInfo;
    mode?: "replace" | "add";
    bindingIndex?: number | null;
  },
): Record<string, string[]> {
  const isApple = isAppleKeyboardPlatform(options?.platformInfo);
  const newKey = canonicalShortcutBindingKey(newBinding, isApple);
  const effective = resolveEffectiveShortcutBindings(overrides, options?.platformInfo);
  const commandEntry = SHORTCUT_COMMANDS.find((entry) => entry.id === commandId);
  const commandScope = commandEntry?.scope ?? "global";
  const next: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    next[key] = [...value];
  }
  const currentBindings = effective[commandId] ?? [];
  if (options?.mode === "replace" && options.bindingIndex != null) {
    const target = options.bindingIndex;
    next[commandId] = currentBindings.map((binding, index) =>
      index === target ? newBinding : binding,
    );
  } else if (options?.mode === "add" || options?.bindingIndex === null) {
    next[commandId] = [...currentBindings, newBinding];
  } else {
    next[commandId] = [newBinding];
  }
  for (const entry of SHORTCUT_COMMANDS) {
    if (entry.id === commandId) {
      continue;
    }
    // Scope isolation: stealing clears occupancy only within the same scope.
    if ((entry.scope ?? "global") !== commandScope) {
      continue;
    }
    const remaining = (effective[entry.id] ?? []).filter((binding) => {
      const candidateKey = canonicalShortcutBindingKey(binding, isApple);
      return newKey === null || candidateKey !== newKey;
    });
    if (remaining.length !== (effective[entry.id] ?? []).length) {
      next[entry.id] = remaining;
    }
  }
  return next;
}

/** Appends `newBinding` onto the effective binding list for `commandId`. */
export function buildShortcutOverridesAfterAppend(
  overrides: Record<string, readonly string[]> | undefined,
  commandId: ShortcutCommandId,
  newBinding: string,
  options?: { platformInfo?: KeyboardShortcutPlatformInfo },
): Record<string, string[]> {
  const effective = resolveEffectiveShortcutBindings(overrides, options?.platformInfo);
  const next: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    next[key] = [...value];
  }
  next[commandId] = [...(effective[commandId] ?? []), newBinding];
  return next;
}

/** Replaces the binding at `bindingIndex` in the effective binding list for `commandId`. */
export function buildShortcutOverridesWithBindingAt(
  overrides: Record<string, readonly string[]> | undefined,
  commandId: ShortcutCommandId,
  bindingIndex: number,
  newBinding: string,
  options?: { platformInfo?: KeyboardShortcutPlatformInfo },
): Record<string, string[]> {
  const effective = resolveEffectiveShortcutBindings(overrides, options?.platformInfo);
  const next: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    next[key] = [...value];
  }
  next[commandId] = (effective[commandId] ?? []).map((binding, index) =>
    index === bindingIndex ? newBinding : binding,
  );
  return next;
}
