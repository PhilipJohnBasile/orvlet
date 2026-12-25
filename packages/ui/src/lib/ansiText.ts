// ANSI terminal text to styled segments for the ai-elements Terminal output (specs/release-provenance-sbom.md,
// "In-repo replacements"). Replaces the ansi-to-react renderer: SGR colors and weights become segment styles,
// every other escape sequence (cursor movement, OSC titles/links, private modes) is dropped, and a carriage
// return overwrites the current line the way a terminal progress bar does.

export interface AnsiStyle {
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  hidden?: boolean;
  strikethrough?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

// The standard 16-color VGA palette, as "r, g, b" triples.
const BASE_COLORS = [
  "0, 0, 0",
  "187, 0, 0",
  "0, 187, 0",
  "187, 187, 0",
  "0, 0, 187",
  "187, 0, 187",
  "0, 187, 187",
  "187, 187, 187",
  "85, 85, 85",
  "255, 85, 85",
  "85, 255, 85",
  "255, 255, 85",
  "85, 85, 255",
  "255, 85, 255",
  "85, 255, 255",
  "255, 255, 255",
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

/** The xterm 256-color palette entry `index` as an `rgb(...)` CSS color, or undefined when out of range. */
export function ansi256Color(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return `rgb(${BASE_COLORS[index]})`;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level}, ${level}, ${level})`;
  }
  const cube = index - 16;
  const r = CUBE_LEVELS[Math.floor(cube / 36)];
  const g = CUBE_LEVELS[Math.floor(cube / 6) % 6];
  const b = CUBE_LEVELS[cube % 6];
  return `rgb(${r}, ${g}, ${b})`;
}

function channel(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined;
}

/** Reads an extended color (`5;n` or `2;r;g;b`) starting at `params[at]`; returns the color and parameters used. */
function extendedColor(params: number[], at: number): { color?: string; used: number } {
  const mode = params[at];
  if (mode === 5) return { color: ansi256Color(params[at + 1] ?? -1), used: 2 };
  if (mode === 2) {
    const [r, g, b] = [channel(params[at + 1]), channel(params[at + 2]), channel(params[at + 3])];
    return { color: r !== undefined && g !== undefined && b !== undefined ? `rgb(${r}, ${g}, ${b})` : undefined, used: 4 };
  }
  return { used: 1 };
}

/** Applies one SGR parameter list to `style`, returning the new style. An empty list resets, as in a terminal. */
export function applySgr(style: AnsiStyle, params: number[]): AnsiStyle {
  let next: AnsiStyle = { ...style };
  if (params.length === 0) return {};
  for (let i = 0; i < params.length; i += 1) {
    const code = params[i] ?? 0;
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 8) next.hidden = true;
    else if (code === 9) next.strikethrough = true;
    else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code === 27) delete next.inverse;
    else if (code === 28) delete next.hidden;
    else if (code === 29) delete next.strikethrough;
    else if (code >= 30 && code <= 37) next.color = `rgb(${BASE_COLORS[code - 30]})`;
    else if (code === 39) delete next.color;
    else if (code >= 40 && code <= 47) next.backgroundColor = `rgb(${BASE_COLORS[code - 40]})`;
    else if (code === 49) delete next.backgroundColor;
    else if (code >= 90 && code <= 97) next.color = `rgb(${BASE_COLORS[code - 90 + 8]})`;
    else if (code >= 100 && code <= 107) next.backgroundColor = `rgb(${BASE_COLORS[code - 100 + 8]})`;
    else if (code === 38 || code === 48) {
      const { color, used } = extendedColor(params, i + 1);
      if (color) {
        if (code === 38) next.color = color;
        else next.backgroundColor = color;
      }
      i += used;
    }
  }
  return next;
}

// CSI (ESC [ ... final byte), OSC (ESC ] ... BEL or ESC \), character-set and other ESC + intermediate
// sequences, two-byte escapes, and the 8-bit CSI.
// oxlint-disable-next-line no-control-regex -- matching terminal control characters is the purpose.
const ESCAPE = /\u001b\[([0-?]*)[ -/]*([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[ -/]+[0-~]|\u001b[@-Z\\-_]|\u009b([0-?]*)[ -/]*([@-~])/g;
// oxlint-disable-next-line no-control-regex -- matching terminal control characters is the purpose.
const SGR_ONLY = /\u001b\[[0-9;:]*m/g;

/**
 * Applies carriage returns per line: text after the last `\r` of a line replaces what came before
 * it, while the SGR sequences written before the `\r` still take effect.
 */
export function applyCarriageReturns(input: string): string {
  return input
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const last = line.lastIndexOf("\r");
      if (last < 0) return line;
      const overwritten = line.slice(0, last);
      const kept = line.slice(last + 1);
      const carried = overwritten.match(SGR_ONLY)?.join("") ?? "";
      return carried + kept;
    })
    .join("\n");
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof AnsiStyle>;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/** Splits terminal output into text segments with their SGR style. Other escape sequences are removed. */
export function parseAnsi(input: string): AnsiSegment[] {
  const text = applyCarriageReturns(input);
  const segments: AnsiSegment[] = [];
  let style: AnsiStyle = {};
  let cursor = 0;
  const push = (chunk: string) => {
    if (!chunk) return;
    const previous = segments[segments.length - 1];
    if (previous && sameStyle(previous.style, style)) previous.text += chunk;
    else segments.push({ text: chunk, style });
  };
  for (const match of text.matchAll(ESCAPE)) {
    push(text.slice(cursor, match.index));
    cursor = (match.index ?? 0) + match[0].length;
    const params = match[1] ?? match[3];
    const final = match[2] ?? match[4];
    if (final === "m" && params !== undefined && !/[<=>?]/.test(params)) {
      const list = params === "" ? [] : params.split(/[;:]/).map((part) => (part === "" ? 0 : Number(part)));
      style = applySgr(style, list.filter((value) => Number.isFinite(value)));
    }
  }
  push(text.slice(cursor));
  return segments;
}

/** The inline CSS for one segment's style (inverse swaps foreground and background). */
export function ansiStyleToCss(style: AnsiStyle): Record<string, string> {
  const css: Record<string, string> = {};
  const color = style.inverse ? (style.backgroundColor ?? "rgb(0, 0, 0)") : style.color;
  const background = style.inverse ? (style.color ?? "rgb(187, 187, 187)") : style.backgroundColor;
  if (color) css.color = color;
  if (background) css.backgroundColor = background;
  if (style.bold) css.fontWeight = "bold";
  if (style.dim) css.opacity = "0.6";
  if (style.italic) css.fontStyle = "italic";
  const lines = [style.underline ? "underline" : "", style.strikethrough ? "line-through" : ""].filter(Boolean);
  if (lines.length) css.textDecoration = lines.join(" ");
  if (style.hidden) css.visibility = "hidden";
  return css;
}
