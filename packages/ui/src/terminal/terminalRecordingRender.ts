/**
 * Renders a terminal recording into frames (specs/terminal-workbench.md, "Recording"): the
 * recording is replayed into an offscreen xterm of the same size (never opened, so nothing is
 * shown or run), each changed screen is drawn by a rasterizer, and unchanged screens are merged.
 */
import * as XTermModule from "@xterm/xterm";
import type { IBufferCell, ITheme, Terminal as XTerm } from "@xterm/xterm";
import type { RgbaFrame } from "@orvlet/shared/animated-image-encoders";
import { planRecordingFrames, recordingPreamble, type TerminalRecording } from "@orvlet/shared/terminal-recording";

export interface ScreenCell {
  chars: string;
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

export interface ScreenSnapshot {
  cols: number;
  rows: number;
  cells: ScreenCell[][];
  cursor: { x: number; y: number } | null;
}

/** Draws a screen into RGBA pixels (canvas in the app). */
export type ScreenRasterizer = (screen: ScreenSnapshot) => { width: number; height: number; data: Uint8Array | Uint8ClampedArray };

const ANSI_NAMES: (keyof ITheme)[] = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];
const ANSI_DEFAULTS = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

function hex(value: number): string {
  return `#${value.toString(16).padStart(6, "0")}`;
}

/** The xterm 256-color palette with the theme's first 16 colors. */
export function buildPalette(theme: ITheme): string[] {
  const palette = ANSI_NAMES.map((name, index) => (typeof theme[name] === "string" ? (theme[name] as string) : ANSI_DEFAULTS[index]!));
  const steps = [0, 95, 135, 175, 215, 255];
  for (let r = 0; r < 6; r += 1) {
    for (let g = 0; g < 6; g += 1) {
      for (let b = 0; b < 6; b += 1) palette.push(hex((steps[r]! << 16) | (steps[g]! << 8) | steps[b]!));
    }
  }
  for (let index = 0; index < 24; index += 1) {
    const level = 8 + index * 10;
    palette.push(hex((level << 16) | (level << 8) | level));
  }
  return palette;
}

function cellColor(cell: IBufferCell, which: "fg" | "bg", palette: string[], fallback: string): string {
  if (which === "fg") {
    if (cell.isFgRGB()) return hex(cell.getFgColor());
    if (cell.isFgPalette()) return palette[cell.getFgColor()] ?? fallback;
    return fallback;
  }
  if (cell.isBgRGB()) return hex(cell.getBgColor());
  if (cell.isBgPalette()) return palette[cell.getBgColor()] ?? fallback;
  return fallback;
}

/** The visible screen of an xterm buffer as colored cells. */
export function snapshotScreen(term: XTerm, theme: ITheme, palette: string[]): ScreenSnapshot {
  const buffer = term.buffer.active;
  const foreground = theme.foreground ?? "#e5e5e5";
  const background = theme.background ?? "#1e1e1e";
  const cells: ScreenCell[][] = [];
  const scratch = buffer.getNullCell();
  for (let row = 0; row < term.rows; row += 1) {
    const line = buffer.getLine(buffer.viewportY + row);
    const rowCells: ScreenCell[] = [];
    for (let col = 0; col < term.cols; col += 1) {
      const cell = line?.getCell(col, scratch);
      if (!cell) {
        rowCells.push({ chars: " ", fg: foreground, bg: background, bold: false, italic: false, underline: false });
        continue;
      }
      let fg = cellColor(cell, "fg", palette, foreground);
      let bg = cellColor(cell, "bg", palette, background);
      if (cell.isInverse()) [fg, bg] = [bg, fg];
      rowCells.push({
        chars: cell.isInvisible() ? " " : cell.getChars() || " ",
        fg,
        bg,
        bold: cell.isBold() !== 0,
        italic: cell.isItalic() !== 0,
        underline: cell.isUnderline() !== 0,
      });
    }
    cells.push(rowCells);
  }
  return { cols: term.cols, rows: term.rows, cells, cursor: { x: buffer.cursorX, y: buffer.cursorY } };
}

/** xterm's Terminal class; Node's CommonJS interop exposes it on the default export only. */
function xtermConstructor(): typeof XTerm {
  const named = (XTermModule as { Terminal?: typeof XTerm }).Terminal;
  return named ?? (XTermModule as unknown as { default: { Terminal: typeof XTerm } }).default.Terminal;
}

function signature(screen: ScreenSnapshot): string {
  return screen.cells.map((row) => row.map((cell) => `${cell.chars}${cell.fg}${cell.bg}${cell.bold ? 1 : 0}`).join("")).join("\n");
}

/**
 * Replays the recording and returns its frames. `shouldContinue` lets the caller stop a long
 * export; `onProgress` reports frames done out of frames planned.
 */
export async function renderRecordingFrames(
  recording: TerminalRecording,
  options: { fps: number; idleLimitMs: number; theme: ITheme },
  rasterize: ScreenRasterizer,
  hooks: { onProgress?: (done: number, total: number) => void; shouldContinue?: () => boolean } = {},
): Promise<RgbaFrame[]> {
  const term = new (xtermConstructor())({ cols: recording.cols, rows: recording.rows, scrollback: 0, allowProposedApi: true });
  const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
  const palette = buildPalette(options.theme);
  const plan = planRecordingFrames(recording.events, options);
  const frames: RgbaFrame[] = [];
  let previous = "";
  let written = 0;
  try {
    await write(recordingPreamble(recording));
    for (let index = 0; index < plan.length; index += 1) {
      if (hooks.shouldContinue && !hooks.shouldContinue()) throw new Error("The export was cancelled.");
      const frame = plan[index]!;
      for (; written < frame.eventCount; written += 1) await write(recording.events[written]!.data);
      const screen = snapshotScreen(term, options.theme, palette);
      const key = signature(screen);
      if (key === previous && frames.length > 0) {
        frames[frames.length - 1]!.delayMs += frame.delayMs;
      } else {
        const pixels = rasterize(screen);
        frames.push({ width: pixels.width, height: pixels.height, data: pixels.data, delayMs: frame.delayMs });
        previous = key;
      }
      hooks.onProgress?.(index + 1, plan.length);
      if (index % 20 === 19) await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    term.dispose();
  }
  return frames;
}
