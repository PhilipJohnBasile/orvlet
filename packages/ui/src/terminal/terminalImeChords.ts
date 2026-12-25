// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Control bytes for Ctrl-chords and Escape pressed while an input method (IME) composition is
// active (specs/terminal-ime-chords.md). xterm ignores key events during composition (`keyCode` 229),
// so with a CJK input method on, Ctrl+C, Ctrl+D and Escape would never reach the shell. The bytes
// come from `event.code`, which stays physical while `event.key` is "Process".

export interface ImeKeyEventLike {
  type: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
}

const CTRL_CODES: Readonly<Record<string, string>> = {
  KeyC: "\u0003",
  KeyD: "\u0004",
};

/** The byte to send for a key pressed during IME composition, or null when xterm should handle the event. */
export function imeControlBytes(event: ImeKeyEventLike): string | null {
  if (event.type !== "keydown") return null;
  if (!event.isComposing && event.keyCode !== 229) return null;
  if (event.altKey || event.metaKey) return null;
  if (event.code === "Escape" && !event.ctrlKey && !event.shiftKey) return "\u001b";
  if (event.ctrlKey && !event.shiftKey) return CTRL_CODES[event.code] ?? null;
  return null;
}
