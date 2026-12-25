// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bounded wait for the terminal's web fonts (specs/terminal-font-remeasure.md). xterm measures a
// character cell once the terminal opens; if the web font loads afterwards, CJK glyph cells have a
// different width and the columns and rows reported to the shell are wrong until a re-fit.

export const TERMINAL_FONT_WAIT_MS = 1500;
/** A wide (CJK) glyph and a Latin glyph, so both cell metrics are measured. */
export const TERMINAL_FONT_PROBE_TEXT = `W${String.fromCodePoint(0x4e2d)}`;

export interface FontFaceSetLike {
  load(font: string, text?: string): Promise<unknown>;
  ready: Promise<unknown>;
}

/** Resolves true when the fonts loaded in time, false when the wait timed out or failed. Never rejects. */
export async function waitForTerminalFonts(
  fonts: FontFaceSetLike | undefined,
  fontSize: number,
  fontFamily: string,
  timeoutMs = TERMINAL_FONT_WAIT_MS,
): Promise<boolean> {
  if (!fonts) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const loaded = Promise.all([fonts.load(`${fontSize}px ${fontFamily}`, TERMINAL_FONT_PROBE_TEXT), fonts.ready]).then(
    () => true as const,
    () => false as const,
  );
  try {
    return await Promise.race([loaded, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
