/**
 * Desktop leader key (specs/keyboard-navigation.md, "Leader key", row 1663): resolution of the
 * stored setting, the save-time conflict check and the second-key lookup. Pure; the overlay and
 * window listener live in `useLeaderKey.tsx`.
 */
import { parseShortcutBinding, SHORTCUT_COMMANDS, type ShortcutCommandId } from "@orvlet/shared";
import type { KeyboardShortcutPlatformInfo } from "@/lib/keyboardShortcuts.js";
import { resolveEffectiveShortcutBindings } from "./bindings.js";
import { isReservedShortcutBinding, isSamePhysicalBinding } from "./conflicts.js";

export interface StoredShortcutLeader {
  key?: string | null;
  bindings?: Record<string, string>;
}

export type LeaderBindings = Readonly<Record<string, ShortcutCommandId>>;

export const DEFAULT_LEADER_BINDINGS: LeaderBindings = {
  s: "openSettings",
  b: "toggleSidebar",
  t: "toggleTerminal",
  f: "findInTask",
  k: "showKeyboardShortcuts",
  a: "nextAttentionTask",
  p: "openCommandCenter",
};

const SECOND_KEY = /^[a-z0-9]$/u;

/** Commands a leader binding may run: window-channel, not composer-scoped. */
export function isLeaderBindableCommand(id: string): id is ShortcutCommandId {
  return SHORTCUT_COMMANDS.some(
    (entry) => entry.id === id && entry.channel === "window" && (entry.scope ?? "global") === "global",
  );
}

export function leaderBindableCommands(): ShortcutCommandId[] {
  return SHORTCUT_COMMANDS.filter((entry) => isLeaderBindableCommand(entry.id)).map((entry) => entry.id);
}

export function isLeaderSecondKey(value: string): boolean {
  return SECOND_KEY.test(value);
}

/** The stored bindings with bad entries dropped; none stored (or none usable) gives the defaults. */
export function resolveLeaderBindings(stored: StoredShortcutLeader | undefined): LeaderBindings {
  const raw = stored?.bindings;
  if (!raw) return DEFAULT_LEADER_BINDINGS;
  const result: Record<string, ShortcutCommandId> = {};
  for (const [char, command] of Object.entries(raw)) {
    const key = char.toLowerCase();
    if (isLeaderSecondKey(key) && isLeaderBindableCommand(command)) result[key] = command;
  }
  return result;
}

export type LeaderKeyConflict =
  | { kind: "no-modifier"; binding: string }
  | { kind: "reserved"; binding: string }
  | { kind: "occupied"; binding: string; ownerCommandId: ShortcutCommandId };

/**
 * Whether `binding` can be the leader key: it needs Cmd/Ctrl/Alt, must not be reserved and must not
 * share a physical key with any effective binding of any command (any channel or scope).
 */
export function checkLeaderKeyConflict(
  binding: string,
  overrides?: Record<string, readonly string[]>,
  platformInfo?: KeyboardShortcutPlatformInfo,
): LeaderKeyConflict | null {
  const parsed = parseShortcutBinding(binding);
  if (!parsed || !(parsed.cmdOrCtrl || parsed.ctrl || parsed.alt || parsed.altGr)) {
    return { kind: "no-modifier", binding };
  }
  if (isReservedShortcutBinding(binding, { platformInfo })) return { kind: "reserved", binding };
  const effective = resolveEffectiveShortcutBindings(overrides);
  for (const entry of SHORTCUT_COMMANDS) {
    for (const candidate of effective[entry.id] ?? []) {
      if (isSamePhysicalBinding(candidate, binding, { platformInfo })) {
        return { kind: "occupied", binding, ownerCommandId: entry.id };
      }
    }
  }
  return null;
}

export interface ResolvedLeader {
  /** The usable leader key, or null (off or conflicting). */
  key: string | null;
  bindings: LeaderBindings;
  /** A stored key that is not used because it conflicts. */
  conflict: LeaderKeyConflict | null;
}

export function resolveLeader(
  stored: StoredShortcutLeader | undefined,
  overrides?: Record<string, readonly string[]>,
  platformInfo?: KeyboardShortcutPlatformInfo,
): ResolvedLeader {
  const bindings = resolveLeaderBindings(stored);
  const key = typeof stored?.key === "string" && stored.key ? stored.key : null;
  if (!key) return { key: null, bindings, conflict: null };
  const conflict = checkLeaderKeyConflict(key, overrides, platformInfo);
  return conflict ? { key: null, bindings, conflict } : { key, bindings, conflict: null };
}

/** The second key a key press names: the physical letter or digit (layout-independent), else the key. */
export function leaderSecondKeyFromEvent(event: { key: string; code?: string }): string | null {
  const code = event.code ?? "";
  const letter = /^Key([A-Z])$/u.exec(code);
  if (letter) return letter[1]!.toLowerCase();
  const digit = /^(?:Digit|Numpad)([0-9])$/u.exec(code);
  if (digit) return digit[1]!;
  const key = event.key.toLowerCase();
  return isLeaderSecondKey(key) ? key : null;
}

export function isModifierOnlyKeyName(key: string): boolean {
  return ["Shift", "Control", "Meta", "Alt", "AltGraph", "OS", "CapsLock", "Fn"].includes(key);
}

/** Display of a second key ("S", "1"). */
export function formatLeaderSecondKey(char: string): string {
  return char.toUpperCase();
}
