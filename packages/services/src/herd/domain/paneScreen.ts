// What a pane shows, for detection (specs/herd.md, "Status"). Pure.

// ESC and BEL are spelled as code points so the patterns hold no literal control characters.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC_END = `(?:${BEL}|${ESC}\\\\)`;
const OSC_TITLE = new RegExp(`${ESC}\\](?:0|2);([^${BEL}${ESC}]*)${OSC_END}`, "gu");

/** The last terminal title the program set (OSC 0 or 2), or "" when none. */
export function lastOscTitle(raw: string): string {
  let title = "";
  for (const match of raw.matchAll(OSC_TITLE)) title = match[1] ?? "";
  return title;
}

const OSC_PROGRESS = new RegExp(`${ESC}\\]9;(4;[^${BEL}${ESC}]*)${OSC_END}`, "gu");

/** The last progress report (OSC 9;4, e.g. `4;1;50`) without the `9;`, or "" when none. */
export function lastOscProgress(raw: string): string {
  let progress = "";
  for (const match of raw.matchAll(OSC_PROGRESS)) progress = match[1] ?? "";
  return progress;
}
