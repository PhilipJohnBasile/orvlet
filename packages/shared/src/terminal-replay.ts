// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Replay of recorded terminal output after a window close or app restart
// (specs/terminal-replay-modes.md). Recorded output holds the escape sequences that switched the
// terminal into full-screen and input-capturing modes; replaying them verbatim would re-enter a mode
// the program already left (or never got to leave), leaving the fresh shell's terminal broken.
// Pure; browser-safe.

export const TERMINAL_REPLAY_RESTART_MARKER = "[Session restarted - output above was recorded before the restart]";

const ESC = "\u001b";
// DEC private modes: cursor-keys, alt screen (47, 1047, 1049), mouse (1000-1006, 1015), focus (1004),
// bracketed paste (2004), synchronized output (2026), cursor visibility (25), save cursor (1048).
const MODE_PATTERN = new RegExp(`${ESC}\\[\\?([0-9;]+)([hl])`, "gu");
const ALT_SCREEN = new Set([47, 1047, 1049]);
const FILTERED = new Set([1, 25, 47, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 1047, 1048, 1049, 2004, 2026]);

/**
 * Recorded output made safe to replay: every filtered private-mode set/reset sequence is removed,
 * and when the recording ends inside the alternate screen (the program was still full-screen) the
 * full-screen content since the last entry is dropped, since it only paints over a different screen.
 */
export function sanitizeTerminalReplay(recorded: string): string {
  let altEntryAt = -1;
  for (const match of recorded.matchAll(MODE_PATTERN)) {
    const modes = match[1]!.split(";").map(Number);
    if (!modes.some((mode) => ALT_SCREEN.has(mode))) continue;
    altEntryAt = match[2] === "h" ? match.index! : -1;
  }
  const kept = altEntryAt >= 0 ? recorded.slice(0, altEntryAt) : recorded;
  return kept.replace(MODE_PATTERN, (sequence, params: string) => {
    const modes = params.split(";").map(Number);
    return modes.every((mode) => FILTERED.has(mode)) ? "" : sequence;
  });
}

/** What to write into a fresh terminal for a restored session: the safe recording, a clean-mode reset and the restart marker. */
export function terminalReplayText(recorded: string): string {
  const safe = sanitizeTerminalReplay(recorded);
  if (!safe) return "";
  const separator = safe.endsWith("\n") ? "" : "\r\n";
  return `${safe}${separator}${ESC}[0m${ESC}[2m${TERMINAL_REPLAY_RESTART_MARKER}${ESC}[0m\r\n`;
}
