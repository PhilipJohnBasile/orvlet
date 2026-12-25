// Agent Office pixel text, terminal windows and emotes (specs/agent-office.md, "Scene"). Original
// Orvlet art drawn in code: a 5x5 uppercase bitmap font and bordered station terminal windows
// (Station White with Void Black type by day, Void Black with Station White type at night).
import { officePalette, rect } from "@/app-shell/agentOfficePixelArt.js";

type Ctx = CanvasRenderingContext2D;

// ── Bitmap font (5x5 uppercase, original) ────────────────────────────────────────────────────

const GLYPHS: Record<string, readonly string[]> = {
  A: [".###.", "#...#", "#####", "#...#", "#...#"],
  B: ["####.", "#...#", "####.", "#...#", "####."],
  C: [".####", "#....", "#....", "#....", ".####"],
  D: ["####.", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "####.", "#....", "#####"],
  F: ["#####", "#....", "####.", "#....", "#...."],
  G: [".####", "#....", "#..##", "#...#", ".####"],
  H: ["#...#", "#...#", "#####", "#...#", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "#####"],
  J: ["..###", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "###..", "#..#.", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#...#", "#...#"],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", ".###."],
  P: ["####.", "#...#", "####.", "#....", "#...."],
  Q: [".###.", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "####.", "#..#.", "#...#"],
  S: [".####", "#....", ".###.", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#.#.#", "##.##", "#...#"],
  X: ["#...#", ".#.#.", "..#..", ".#.#.", "#...#"],
  Y: ["#...#", ".#.#.", "..#..", "..#..", "..#.."],
  Z: ["#####", "...#.", "..#..", ".#...", "#####"],
  "0": [".###.", "#..##", "#.#.#", "##..#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", ".###."],
  "2": ["####.", "....#", ".###.", "#....", "#####"],
  "3": ["####.", "....#", ".###.", "....#", "####."],
  "4": ["#...#", "#...#", "#####", "....#", "....#"],
  "5": ["#####", "#....", "####.", "....#", "####."],
  "6": [".###.", "#....", "####.", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", "..#.."],
  "8": [".###.", "#...#", ".###.", "#...#", ".###."],
  "9": [".###.", "#...#", ".####", "....#", ".###."],
  ".": [".....", ".....", ".....", ".....", "..#.."],
  ",": [".....", ".....", ".....", "..#..", ".#..."],
  ":": [".....", "..#..", ".....", "..#..", "....."],
  "!": ["..#..", "..#..", "..#..", ".....", "..#.."],
  "?": [".###.", "....#", "..##.", ".....", "..#.."],
  "-": [".....", ".....", ".###.", ".....", "....."],
  _: [".....", ".....", ".....", ".....", "#####"],
  "/": ["....#", "...#.", "..#..", ".#...", "#...."],
  "(": ["..#..", ".#...", ".#...", ".#...", "..#.."],
  ")": ["..#..", "...#.", "...#.", "...#.", "..#.."],
  "'": ["..#..", "..#..", ".....", ".....", "....."],
  '"': [".#.#.", ".#.#.", ".....", ".....", "....."],
  "+": [".....", "..#..", ".###.", "..#..", "....."],
  "#": [".#.#.", "#####", ".#.#.", "#####", ".#.#."],
  "%": ["#...#", "...#.", "..#..", ".#...", "#...#"],
  "&": [".##..", "#..#.", ".##.#", "#..#.", ".##.#"],
  "@": [".###.", "#.###", "#.#.#", "#.###", ".###."],
  "=": [".....", ".###.", ".....", ".###.", "....."],
};
export const PIXEL_FONT_GLYPHS = GLYPHS;
const GLYPH_ADVANCE = 6;
const SPACE_ADVANCE = 4;

/** Upper-cases and maps text to the glyph set ("…" → "...", unknown → "?"). */
export function pixelText(text: string): string {
  return text
    .replaceAll("…", "...")
    .replaceAll("·", "-")
    .replaceAll("—", "-")
    .toUpperCase()
    .replace(/[^\sA-Z0-9.,:!?\-_/()'"+#%&@=]/gu, "?")
    .replace(/\s+/gu, " ");
}

export function pixelTextWidth(text: string): number {
  let width = 0;
  for (const char of pixelText(text)) width += char === " " ? SPACE_ADVANCE : GLYPH_ADVANCE;
  return Math.max(0, width - 1);
}

/** Truncates to a pixel width with "..." when it does not fit. */
export function fitPixelText(text: string, maxWidth: number): string {
  const clean = pixelText(text).trim();
  if (pixelTextWidth(clean) <= maxWidth) return clean;
  let out = clean;
  while (out.length > 0 && pixelTextWidth(`${out}...`) > maxWidth) out = out.slice(0, -1);
  return `${out.trimEnd()}...`;
}

export function drawPixelText(ctx: Ctx, text: string, x: number, y: number, color: string) {
  ctx.fillStyle = color;
  let cursor = x;
  for (const char of pixelText(text)) {
    if (char === " ") {
      cursor += SPACE_ADVANCE;
      continue;
    }
    const glyph = GLYPHS[char] ?? GLYPHS["?"]!;
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 5; col += 1) if (glyph[row]![col] === "#") ctx.fillRect(cursor + col, y + row, 1, 1);
    }
    cursor += GLYPH_ADVANCE;
  }
}

// ── Windows and emotes ───────────────────────────────────────────────────────────────────────

const WINDOW = {
  day: { fill: "#f2f1ed", edge: "#050608", rule: "#747d89", name: "#050608", text: "#3a4049", alert: "#c80f24" },
  night: { fill: "#050608", edge: "#f2f1ed", rule: "#747d89", name: "#f2f1ed", text: "#b9bec5", alert: "#ff5a6a" },
} as const;

export interface DialogueBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DIALOGUE_MAX_WIDTH = 132;

/** Size of a two-line JRPG window for a name and a status line. */
export function dialogueSize(name: string, status: string): { width: number; height: number } {
  const inner = Math.min(DIALOGUE_MAX_WIDTH - 8, Math.max(pixelTextWidth(fitPixelText(name, DIALOGUE_MAX_WIDTH - 8)), pixelTextWidth(fitPixelText(status, DIALOGUE_MAX_WIDTH - 8))));
  return { width: inner + 8, height: 21 };
}

/** A bordered station terminal window (rounded pixel corners) with a name, a rule and a status. */
export function drawDialogue(ctx: Ctx, box: DialogueBox, name: string, status: string, alert: boolean, night = false) {
  const { x, y, width, height } = box;
  const theme = night ? WINDOW.night : WINDOW.day;
  rect(ctx, "rgba(5, 6, 8, 0.25)", x + 2, y + height, width - 2, 1); // drop shadow
  rect(ctx, theme.edge, x + 1, y, width - 2, height);
  rect(ctx, theme.edge, x, y + 1, width, height - 2);
  rect(ctx, theme.fill, x + 1, y + 1, width - 2, height - 2);
  ctx.fillStyle = theme.rule;
  ctx.fillRect(x + 2, y + 2, width - 4, 1);
  ctx.fillRect(x + 2, y + height - 3, width - 4, 1);
  for (let dot = x + 4; dot < x + width - 4; dot += 2) ctx.fillRect(dot, y + 10, 1, 1);
  drawPixelText(ctx, fitPixelText(name, width - 8), x + 4, y + 4, theme.name);
  drawPixelText(ctx, fitPixelText(status, width - 8), x + 4, y + 12, alert ? theme.alert : theme.text);
}

/** A small speech-bubble emote ("!", "?", "...", "Zzz") centred above (x, y). */
export function drawEmote(ctx: Ctx, emote: string, cx: number, bottom: number, night: boolean, phase: number) {
  const p = officePalette(night);
  const text = emote === "Zzz" ? (phase % 2 === 0 ? "Z" : "ZZ") : emote === "..." ? ".".repeat((phase % 3) + 1) : emote;
  const width = Math.max(7, pixelTextWidth(text) + 4);
  const x = Math.round(cx - width / 2);
  const y = bottom - 9;
  rect(ctx, p.outline, x, y, width, 8);
  rect(ctx, night ? "#f2f1ed" : "#ffffff", x + 1, y + 1, width - 2, 6);
  rect(ctx, p.outline, Math.round(cx) - 1, y + 8, 2, 1);
  // Signal red only for "needs you"; the rest stay in the station's quiet tones.
  const color = emote === "!" ? "#c80f24" : emote === "?" ? "#b06400" : emote === "Zzz" ? "#4f7fb8" : "#050608";
  drawPixelText(ctx, text, x + 2, y + 2 - (text === "." || text === ".." || text === "..." ? 1 : 0), color);
}
