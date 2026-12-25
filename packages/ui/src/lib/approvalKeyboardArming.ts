/**
 * Keyboard arming for approval surfaces (specs/tool-approvals.md, "Keyboard arming after focus
 * changes"). Orvlet can be brought forward and put an approval under the keyboard without the user
 * deciding to look at it (a notification click, the BLE buddy's unauthenticated "open" button, the
 * keypad's focus-required fallback, a request that appears while the user types). Answer keys are
 * ignored for a short delay after that, and only a key pressed after the surface was armed counts.
 */

/** How long answer keys are ignored after a surface appears, gains focus or the window activates. */
export const APPROVAL_KEYBOARD_ARMING_DELAY_MS = 750;

/**
 * A held shortcut or keypad key (⇧⌘Y, a keypad's global shortcut, a menu accelerator) arrives as a
 * stream of commands with no key event the surface can see. Once one is refused, later commands
 * count as the same held key until none arrived for this long (longer than any key-repeat interval).
 */
export const APPROVAL_COMMAND_RELEASE_GAP_MS = 300;

export interface ApprovalAnswerKeyEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

const TEXT_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "password",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

/** A field where Space and digits are typed text rather than a choice. */
export function isTextEntryTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as {
    tagName?: unknown;
    type?: unknown;
    isContentEditable?: unknown;
  };
  if (element.isContentEditable === true) return true;
  const tagName = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tagName === "TEXTAREA") return true;
  if (tagName !== "INPUT") return false;
  const type = typeof element.type === "string" ? element.type.toLowerCase() : "";
  return TEXT_INPUT_TYPES.has(type);
}

/**
 * Keys that can answer: Enter (any modifiers), Space and plain digits. In a text field only Enter
 * answers. Arrows, Tab and Escape only move or decline and are never delayed.
 */
export function isApprovalAnswerKey(event: ApprovalAnswerKeyEvent, target?: unknown): boolean {
  if (event.key === "Enter") return true;
  if (isTextEntryTarget(target)) return false;
  if (event.key === " " || event.key === "Spacebar") return true;
  if (/^[0-9]$/u.test(event.key)) {
    return event.metaKey !== true && event.ctrlKey !== true && event.altKey !== true;
  }
  return false;
}

export interface ApprovalKeyboardArming {
  /** The surface appeared, focus entered it, or the window was activated: disarm for the delay. */
  disarm(): void;
  /** A pointer press inside the surface: the user is looking at it, so arm at once. */
  armByPointer(): void;
  isArmed(): boolean;
  /** Milliseconds until the delay ends (0 when armed). */
  msUntilArmed(): number;
  /**
   * Decides whether an answer key-down may answer. A repeat, a key-down while disarmed, and any
   * key-down of a key whose earlier press was refused (it is still held) are refused.
   */
  admitKeyDown(event: { code?: string; key: string; repeat?: boolean }): boolean;
  /** Returns true when the released key had been refused, so its key-up must be cancelled too. */
  releaseKey(event: { code?: string; key: string }): boolean;
  /** The window lost focus: a held key is released elsewhere, so forget refused presses. */
  forgetHeldKeys(): void;
  /**
   * Decides whether an answer command without a key event (⇧⌘Y, keypad approve/deny) may answer.
   * Refused while disarmed, and a command stream that began while disarmed stays refused until it
   * pauses for APPROVAL_COMMAND_RELEASE_GAP_MS (the key was released).
   */
  admitCommand(): boolean;
}

function keyIdentity(event: { code?: string; key: string }): string {
  return event.code && event.code.length > 0 ? `code:${event.code}` : `key:${event.key}`;
}

export function createApprovalKeyboardArming(options?: {
  delayMs?: number;
  now?: () => number;
}): ApprovalKeyboardArming {
  const delayMs = options?.delayMs ?? APPROVAL_KEYBOARD_ARMING_DELAY_MS;
  const now = options?.now ?? (() => Date.now());
  let disarmedAt = now();
  let armedByPointer = false;
  const refusedKeys = new Set<string>();
  let commandHeld = false;
  let lastCommandAt = Number.NEGATIVE_INFINITY;

  const elapsed = (): number => {
    const current = now();
    // A clock that went backwards restarts the delay instead of arming early or never.
    if (current < disarmedAt) disarmedAt = current;
    return current - disarmedAt;
  };

  const isArmed = (): boolean => armedByPointer || elapsed() >= delayMs;

  return {
    disarm() {
      disarmedAt = now();
      armedByPointer = false;
    },
    armByPointer() {
      armedByPointer = true;
    },
    isArmed,
    msUntilArmed() {
      return isArmed() ? 0 : Math.max(0, delayMs - elapsed());
    },
    admitKeyDown(event) {
      const identity = keyIdentity(event);
      if (event.repeat === true || !isArmed() || refusedKeys.has(identity)) {
        refusedKeys.add(identity);
        return false;
      }
      return true;
    },
    releaseKey(event) {
      return refusedKeys.delete(keyIdentity(event));
    },
    forgetHeldKeys() {
      refusedKeys.clear();
    },
    admitCommand() {
      const current = now();
      const sinceLast = current - lastCommandAt;
      lastCommandAt = current;
      if (commandHeld && sinceLast >= 0 && sinceLast < APPROVAL_COMMAND_RELEASE_GAP_MS) return false;
      if (!isArmed()) {
        commandHeld = true;
        return false;
      }
      commandHeld = false;
      return true;
    },
  };
}
