// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3194: the conditions a keyboard rule's `when` can name, read from the page at the moment of the key press.
import type { ShortcutWhenContext } from "@orvlet/shared/shortcut-rules";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";

function isComposerEmpty(doc: Document): boolean {
  const input = doc.querySelector('[data-testid="v4-composer-input"]');
  if (!input) return true;
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    return input.value.trim().length === 0;
  }
  const editable = input.querySelector('[contenteditable="true"]') ?? input;
  const text = (editable.textContent ?? "").replace(/[\u200B\uFEFF]/gu, "").trim();
  return text.length === 0;
}

export function readShortcutWhenContext(target: EventTarget | null, platform: { onWindowShortcutCommand?: unknown } | null | undefined, doc: Document = document): ShortcutWhenContext {
  const element = target instanceof Element ? target : doc.activeElement;
  const within = (selector: string) => Boolean(element?.closest(selector));
  return {
    terminalFocus: within(".xterm, [data-terminal-session]"),
    composerFocus: within('[data-testid="v4-composer-input"], [data-focus-area="composer"]'),
    composerEmpty: isComposerEmpty(doc),
    sidebarFocus: within('[data-focus-area="sidebar"], [data-workspace-sidebar-panel]'),
    settingsOpen: doc.querySelector('[data-focus-area="settings-list"]') !== null,
    // The composer shows its Stop control while a turn runs.
    turnRunning: doc.querySelector('[data-testid="v4-stop"]') !== null,
    isDesktop: Boolean(platform?.onWindowShortcutCommand),
    isMac: isAppleKeyboardPlatform(),
  };
}
