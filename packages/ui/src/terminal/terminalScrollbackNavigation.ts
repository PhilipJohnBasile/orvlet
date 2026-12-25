// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3198: Shift+PageUp/PageDown scroll a page and Ctrl/Cmd+Shift+Home/End jump to the oldest and
// newest output. Both terminal modes (the bottom panel and the persistent side pane) use this one
// handler so their keys cannot drift apart.
export interface ScrollbackNavigableTerminal {
  readonly buffer: { readonly active: { readonly type: "normal" | "alternate" } };
  input(data: string, wasUserInput?: boolean): void;
  scrollPages(delta: number): void;
  scrollToTop(): void;
  scrollToBottom(): void;
}

export interface ScrollbackNavigationKey {
  type: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  preventDefault?(): void;
  isComposing?: boolean;
  keyCode?: number;
}

/** Consumes only the row 3198 navigation keys; every other key stays with xterm or the shell. */
export function handleTerminalScrollbackNavigationKey(
  term: ScrollbackNavigableTerminal,
  event: ScrollbackNavigationKey,
  isApple: boolean,
): boolean {
  if (event.type !== "keydown" || !event.shiftKey || event.isComposing || event.keyCode === 229) return false;
  if (term.buffer.active.type === "alternate") {
    // xterm 5.5 treats Shift+PageUp/Down as viewport scrolling even on the alternate screen.
    // Forward through the normal user-input path so the fullscreen program actually receives it.
    if (event.key !== "PageUp" && event.key !== "PageDown") return false;
    const modifier = 2 + (event.altKey ? 2 : 0) + (event.ctrlKey ? 4 : 0) + (event.metaKey ? 8 : 0);
    term.input(`\x1b[${event.key === "PageUp" ? 5 : 6};${modifier}~`, true);
    event.preventDefault?.();
    return true;
  }
  if (event.altKey) return false;
  if (event.ctrlKey || event.metaKey) {
    if (isApple ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
    if (event.key !== "Home" && event.key !== "End") return false;
    if (event.key === "Home") term.scrollToTop();
    else term.scrollToBottom();
    return true;
  }
  if (event.key !== "PageUp" && event.key !== "PageDown") return false;
  term.scrollPages(event.key === "PageUp" ? -1 : 1);
  return true;
}
