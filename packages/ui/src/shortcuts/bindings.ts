/**
 * Shortcut execution core — the only implementation for matching, recording, entry tables, and conflict testing.
 *
 * - Key knowledge (format parsing, platform-specific modifier key semantics, reserved keys) may exist only in this module and shared/shortcutCommands.ts;
 * - All are pure functions that take DOM events as structured parameters, making it easy to cover port and key boundaries uniformly;
 * - IME compositions (isComposing / Process / Dead / keyCode 229) and long repeats are neither matched nor recorded.
 */
import {
  type ParsedShortcutBinding,
  type ShortcutCommandEntry,
  type ShortcutCommandId,
  parseShortcutBinding,
  serializeShortcutBinding,
  SHORTCUT_COMMANDS,
} from "@orvlet/shared";
import {
  isAppleKeyboardPlatform,
  type KeyboardShortcutPlatformInfo,
} from "@/lib/keyboardShortcuts.js";
import { logger } from "@/logger.js";

/** The keyboard event structure required for matching/recording (a subset of KeyboardEvent, constructible in tests). */
export interface ShortcutBindingEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  /** Compatible with the old event model; for Chinese and other IME compositions, Chromium reports keyCode 229. */
  keyCode?: number;
}

// ============================================================================
// Noise filtering (IME / long repeat)
// ============================================================================

/** Determines whether the event is an IME composition event (isComposing / Process / Dead / keyCode 229). */
function isImeEvent(event: ShortcutBindingEvent): boolean {
  return (
    event.isComposing === true ||
    event.key === "Process" ||
    event.key === "Dead" ||
    event.keyCode === 229
  );
}

/** Determines whether the event is noise that should not trigger a shortcut: long-press repeat, IME composition, dead key. */
function isShortcutEventNoise(event: ShortcutBindingEvent): boolean {
  return event.repeat === true || isImeEvent(event);
}

// ============================================================================
// event.code → Standard key name display (a reliable source under keyboard layout differences)
// ============================================================================

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    Array.from({ length: 26 }, (_, index) => [
      `Key${String.fromCharCode(65 + index)}`,
      String.fromCharCode(97 + index),
    ]),
  ),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`Digit${index}`, String(index)])),
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, `F${index + 1}`]),
  ),
  BracketLeft: "[",
  BracketRight: "]",
  Equal: "=",
  Minus: "-",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Backslash: "\\",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  // Enter on the composer records the Command domain/match; NumpadEnter is not displayed (handling undefined behavior)
  Enter: "Enter",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Delete: "Delete",
  Insert: "Insert",
  // Only valid with a modifier as a global binding (bare Tab / Escape are reserved; conflicts.ts).
  Tab: "Tab",
  Escape: "Escape",
};

/** Standard key name → expected event.code (an extended version of the existing keyboardShortcuts.getExpectedShortcutCode). */
const KEY_TO_CODE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CODE_TO_KEY).map(([code, key]) => [key, code]),
);

// ============================================================================
// The general matching
// ============================================================================

/**
 * The general match: binding (Regulate the sequence series) and whether the keyboard event is fatal.
 *
 * Modification key to accurately match: the actual event-touched modification key must be with binding The statement is fully consistent,
 * Excessive repair key (such as Cmd+Ctrl+K in fate CmdOrCtrl+K)Not in fate.
 * - CmdOrCtrl: macOS = meta and no ctrl; Windows/Linux = ctrl and no meta (Platform isolation keyboardShortcuts.ts);
 * - Ctrl: explicit Ctrl; in Windows/Linux Up and CmdOrCtrl Similarity (recording on these platforms will only produce CmdOrCtrl);
 * - AltGr: Windows/Linux on physics AltGr being Chromium Reported by ctrl+alt with the press.
 */
export function matchesShortcutBinding(
  event: ShortcutBindingEvent,
  binding: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
): boolean {
  if (isShortcutEventNoise(event)) {
    return false;
  }
  const parsed = parseShortcutBinding(binding);
  if (parsed === null) {
    return false;
  }

  const isApple = isAppleKeyboardPlatform(platformInfo);
  if (!modifiersMatch(event, parsed, isApple)) {
    return false;
  }
  return eventMatchesKey(event, parsed.key);
}

function modifiersMatch(
  event: ShortcutBindingEvent,
  parsed: ParsedShortcutBinding,
  isApple: boolean,
): boolean {
  const { metaKey: meta, ctrlKey: ctrl, altKey: alt, shiftKey: shift } = event;

  // AltGr and Ctrl+Alt Physical is not distinctive Windows/Linux of Ctrl+Alt+B When the existing connection is the same,
  // Therefore AltGr Connected with cmdOrCtrl/ctrl + Alt Binding matchs the same physical combination, not making exclusive judgment.
  const wantPrimaryOrCtrl = parsed.altGr || parsed.cmdOrCtrl || (!isApple && parsed.ctrl);
  const wantCtrl = !parsed.altGr && !parsed.cmdOrCtrl && parsed.ctrl && isApple;
  const wantAlt = parsed.altGr || parsed.alt;

  // Bare keys (Enter/F5, direction keys, and keys with no modifier) must
  // require the modifier to be lifted, otherwise Cmd+Enter would match bare
  // Enter — when the command table is full, the hidden Enter gap is fatal
  // after entry.
  if (!wantPrimaryOrCtrl && !wantCtrl && (meta || ctrl)) {
    return false;
  }

  if (wantPrimaryOrCtrl) {
    const ok = isApple ? meta && !ctrl : ctrl && !meta;
    if (!ok) {
      return false;
    }
  }
  if (wantCtrl) {
    // macOS explicit Ctrl (The system Emacs Edit the reserve zone, the user’s visible linking only enters into force).
    if (!ctrl || meta) {
      return false;
    }
  }
  if (wantAlt !== alt) {
    return false;
  }
  return parsed.shift === shift;
}

/**
 * Detect a bare Shift+printable single character (for example Shift+f).
 * A combination like this is the same physical event as "typing an uppercase letter"; the event target is an editable element,
 * in which case it must be let through, otherwise the user cannot type the uppercase letter in the input box (calling preventDefault on the key would consume it and trigger the command).
 */
export function isShiftOnlyPrintableBinding(binding: string): boolean {
  const parsed = parseShortcutBinding(binding);
  if (parsed === null) {
    return false;
  }
  return (
    !parsed.cmdOrCtrl &&
    !parsed.ctrl &&
    !parsed.alt &&
    !parsed.altGr &&
    parsed.shift &&
    parsed.key.length === 1
  );
}

/**
 * The target of the short key event is to edit the elements ( input/textarea/select or contenteditable).
 * and isShiftOnlyPrintableBinding Additional: can be edited through the purely target Shift Can print the key.
 * none DOM The Environment ( node and the subordinate false.
 */
export function isEditableShortcutEventTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Key to match: event.key The writing is priority event.code The bottom ( macOS Option Rewrite or not US The arrangement). */
function eventMatchesKey(event: Pick<ShortcutBindingEvent, "key" | "code">, key: string): boolean {
  if (event.key === key) {
    return true;
  }
  if (event.key.length === 1 && event.key.toLowerCase() === key) {
    return true;
  }
  if (event.code !== undefined) {
    return KEY_TO_CODE[key] === event.code;
  }
  return false;
}

// ============================================================================
// The Recorder
// ============================================================================

type ShortcutRecordResult =
  | { kind: "pending" }
  | { kind: "binding"; binding: string }
  | { kind: "invalid"; reason: "no-modifier" | "unsupported-key" };

function isModifierOnlyKey(key: string): boolean {
  return (
    key === "Shift" ||
    key === "Control" ||
    key === "Meta" ||
    key === "Alt" ||
    key === "AltGraph" ||
    key === "OS"
  );
}

/**
 * Recording keyboard events is standard linking string.
 *
 * - pending: a modifier-only press / IME noise with no key code — keep
 *   waiting for the user to press the full combination;
 * - binding: a legitimate combination (the primary modifier is unified by
 *   platform: Cmd on mac, Ctrl on win/linux → CmdOrCtrl; an explicit Ctrl on
 *   mac stays Ctrl);
 * - invalid: a normal key (except F keys and direction keys) or an
 *   unsupported key.
 *
 * The key name prefers event.code, the physical key (Shift+7 records "7" in
 * any layout, not "&"); event.key is only a fallback. IME events
 * (isComposing / Process / 229) have unreliable key values, but event.code
 * is the physical key — recording is the obvious intent after clicking the
 * Record button, and when a Chinese input method opens focus inside the
 * element, Shift+letters become IME input, so recording still uses the code
 * (compatible with the old filter side, see isShortcutEventNoise). Escape /
 * Backspace recording (cancel / remove) is handled by the settings-page UI.
 */
export function recordShortcutBinding(
  event: ShortcutBindingEvent,
  platformInfo?: KeyboardShortcutPlatformInfo,
): ShortcutRecordResult {
  if (event.repeat === true || isModifierOnlyKey(event.key)) {
    return { kind: "pending" };
  }

  if (isImeEvent(event)) {
    const codeKey = event.code !== undefined ? CODE_TO_KEY[event.code] : undefined;
    if (codeKey === undefined) {
      return { kind: "pending" };
    }
    return buildRecordedBinding(event, codeKey, platformInfo);
  }

  const key =
    event.code !== undefined
      ? (CODE_TO_KEY[event.code] ?? normalizeEventKey(event.key))
      : normalizeEventKey(event.key);
  if (key === null) {
    return { kind: "invalid", reason: "unsupported-key" };
  }
  return buildRecordedBinding(event, key, platformInfo);
}

/** Recording Back: Repair Key Test + The platform is one + sequentialization (the key name has been extracted by the calling party). */
function buildRecordedBinding(
  event: ShortcutBindingEvent,
  key: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
): ShortcutRecordResult {
  const isApple = isAppleKeyboardPlatform(platformInfo);
  const hasModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
  // F Key to / The name key (multi-character) such as the direction key allows no modified single key; the ordinary character key must have at least one modified key.
  const namedKey = key.length > 1;
  if (!hasModifier && !namedKey) {
    return { kind: "invalid", reason: "no-modifier" };
  }

  const parsed: ParsedShortcutBinding = {
    // AltGr and Ctrl+Alt physically indistinguishable; recording consistently produces CmdOrCtrl+Alt (The user’s mind is Ctrl+Alt).
    cmdOrCtrl: isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey,
    ctrl: isApple ? event.ctrlKey && !event.metaKey : false,
    alt: event.altKey,
    shift: event.shiftKey,
    altGr: false,
    key,
  };

  // mac of Cmd+Ctrl+The combination, win/linux of pure Meta (Win Combination with the platform
  // cmdOrCtrl/ctrl Two to return false, and above hasModifier With the original event test has been released, the sequenced product will become
  // The bare key (for example "k") — not kept in a blacklist and not
  // triggering conflict detection, the full application would fire the
  // command on every key press and swallow input. The modifier key pressed
  // before is not lost in the turn.
  if ((event.metaKey || event.ctrlKey) && !parsed.cmdOrCtrl && !parsed.ctrl) {
    return { kind: "invalid", reason: "unsupported-key" };
  }

  const binding = serializeShortcutBinding(parsed);
  if (binding === null) {
    return { kind: "invalid", reason: "unsupported-key" };
  }
  return { kind: "binding", binding };
}

/** event.key → Standard Key Name (only) fallback Route: Single characters small writing, name key original. */
function normalizeEventKey(rawKey: string): string | null {
  if (rawKey.length === 1) {
    return /^[a-zA-Z0-9[\]=\-,./;'\\`]$/.test(rawKey) ? rawKey.toLowerCase() : null;
  }
  return rawKey in KEY_TO_CODE ? rawKey : null;
}

// ============================================================================
// Recording is suppressed
// ============================================================================

let shortcutRecordingActive = false;

/**
 * Set the page into the fast key recording mode true.
 * Recording and listening useAppKeyboard The same window capture Listen to, but register later (click the recording button to hang),
 * The first-registered handler runs first — the recording-click combination
 * would first trigger the original command and then enter recording, so
 * changing the key would never succeed.
 * useAppKeyboard Check this short route of the label before distribution; menu The canal is platform.setShortcutRecordingActive
 * Notification main Temporary removal of the menu accelerator (macOS The system menu is first renderer Eat the key).
 */
export function setShortcutRecordingActive(active: boolean): void {
  shortcutRecordingActive = active;
}

export function isShortcutRecordingActive(): boolean {
  return shortcutRecordingActive;
}

// ============================================================================
// In force of
// ============================================================================

export type EffectiveShortcutBindings = Readonly<Record<ShortcutCommandId, readonly string[]>>;

/**
 * Physical-key canonicalization shared by effective-binding derivation (`bindings.ts`) and conflict
 * detection (`conflicts.ts`). Mirrors `modifiersMatch` semantics so platform-equivalent bindings
 * (such as `CmdOrCtrl+m` vs `Ctrl+m` on non-Apple platforms, or `AltGr` modifier folding) produce
 * the same comparison key.
 */
export function canonicalShortcutBindingKey(binding: string, isApple: boolean): string | null {
  const parsed = parseShortcutBinding(binding);
  if (parsed === null) {
    return null;
  }
  if (isApple) {
    // On Apple platforms, `modifiersMatch` treats `altGr` as primary + alt (`CmdOrCtrl+Alt`).
    return `${parsed.cmdOrCtrl || parsed.altGr ? 1 : 0}${parsed.ctrl ? 1 : 0}${
      parsed.alt || parsed.altGr ? 1 : 0
    }${parsed.shift ? 1 : 0}:${parsed.key}`;
  }
  return `${parsed.cmdOrCtrl || parsed.ctrl || parsed.altGr ? 1 : 0}${
    parsed.alt || parsed.altGr ? 1 : 0
  }${parsed.shift ? 1 : 0}:${parsed.key}`;
}

export interface ResolveEffectiveShortcutBindingsOptions {
  platformInfo?: KeyboardShortcutPlatformInfo;
  /**
   * Optional active global leader-key chord prefix (e.g. `"Ctrl+k"`). When provided, un-overridden
   * `window`-channel `global`-scope commands yield any default binding physically equivalent to
   * this prefix so newly shipped defaults cannot hijack the user's leader chord.
   */
  leaderKey?: string | null;
}

function normalizeResolveShortcutOptions(
  input?: KeyboardShortcutPlatformInfo | ResolveEffectiveShortcutBindingsOptions,
): ResolveEffectiveShortcutBindingsOptions {
  if (!input) return {};
  if ("platformInfo" in input || "leaderKey" in input) {
    return input;
  }
  if ("platform" in input || "userAgent" in input) {
    return { platformInfo: input };
  }
  return {};
}

/**
 * Pure derivation of effective shortcut bindings from `SHORTCUT_COMMANDS` defaults and user
 * overrides (whole-group replacement). Never mutates `overrides` or persisted settings:
 * - An explicit empty array (`[]`) marks the command unassigned without falling back to defaults.
 * - An override whose entries are all invalid falls back to defaults and does not count as an
 *   explicit override.
 * - Default-key yielding (row 3318): un-overridden `window`-channel commands automatically drop any
 *   default binding physically equivalent to an explicit override on another command in the same
 *   scope (or an active global `leaderKey` chord prefix when supplied) so newly shipped defaults
 *   never hijack existing user overrides or leader chords. Removing that override or prefix
 *   restores the yielded default automatically. `menu`-channel defaults stay aligned with Main's
 *   `resolveMenuAccelerator` and are not yielded here.
 */
export function resolveEffectiveShortcutBindings(
  overrides?: Record<string, readonly string[]>,
  platformInfoOrOptions?: KeyboardShortcutPlatformInfo | ResolveEffectiveShortcutBindingsOptions,
): EffectiveShortcutBindings {
  const { platformInfo, leaderKey } = normalizeResolveShortcutOptions(platformInfoOrOptions);
  const explicit = new Map<ShortcutCommandId, readonly string[]>();
  for (const entry of SHORTCUT_COMMANDS) {
    const override = overrides?.[entry.id];
    if (override === undefined) {
      continue;
    }
    const valid = override.filter((binding) => parseShortcutBinding(binding) !== null);
    if (override.length > 0 && valid.length === 0) {
      logger.warn("[shortcuts] All override bindings are invalid; falling back to defaults", {
        commandId: entry.id,
        override,
      });
      continue;
    }
    if (valid.length !== override.length) {
      logger.warn("[shortcuts] Ignoring invalid override entries", {
        commandId: entry.id,
        override,
      });
    }
    explicit.set(entry.id, valid);
  }

  const isApple = isAppleKeyboardPlatform(platformInfo);
  const leaderCanonicalKey =
    typeof leaderKey === "string" && leaderKey ? canonicalShortcutBindingKey(leaderKey, isApple) : null;
  const effective = {} as Record<ShortcutCommandId, readonly string[]>;
  for (const entry of SHORTCUT_COMMANDS) {
    const own = explicit.get(entry.id);
    if (own !== undefined) {
      effective[entry.id] = own;
      continue;
    }
    if (entry.channel === "menu" || (explicit.size === 0 && leaderCanonicalKey === null)) {
      effective[entry.id] = entry.defaultBindings;
      continue;
    }
    const kept = entry.defaultBindings.filter(
      (binding) =>
        !isTakenByOtherExplicitOverride(entry, binding, explicit, isApple, leaderCanonicalKey),
    );
    effective[entry.id] =
      kept.length === entry.defaultBindings.length ? entry.defaultBindings : kept;
  }
  return effective;
}

/**
 * Returns true when another command in the same scope explicitly overrides a physically equivalent
 * key, or when a global `window`-channel default collides with the active leader-key chord prefix.
 */
function isTakenByOtherExplicitOverride(
  entry: ShortcutCommandEntry,
  binding: string,
  explicit: ReadonlyMap<ShortcutCommandId, readonly string[]>,
  isApple: boolean,
  leaderCanonicalKey: string | null,
): boolean {
  const key = canonicalShortcutBindingKey(binding, isApple);
  if (key === null) {
    return false;
  }
  const scope = entry.scope ?? "global";
  if (scope === "global" && leaderCanonicalKey !== null && key === leaderCanonicalKey) {
    return true;
  }
  for (const other of SHORTCUT_COMMANDS) {
    if (other.id === entry.id || (other.scope ?? "global") !== scope) {
      continue;
    }
    const otherBindings = explicit.get(other.id);
    if (
      otherBindings?.some(
        (candidate) => canonicalShortcutBindingKey(candidate, isApple) === key,
      )
    ) {
      return true;
    }
  }
  return false;
}
