// Agent Office pixel art (specs/agent-office.md, "Scene"). Every tile, prop, sprite, glyph and
// window here is original Orvlet art drawn in code: an orbital station deck in a retro
// space-age mood, seen in the three-quarter (oblique top-down) view of 16-bit console RPGs.
// Furniture shows a top face, a front face and some height, and casts a shadow. Tall props
// rise into the tile above and are drawn in y-order with the crew sprites, so they hide whoever
// stands behind them. The palette is built on the brand anchors (Void Black, Station White,
// Orbital Silver, one signal red for "needs you"). There is a day set for the light app theme and
// a night-cycle set derived from it for dark. No third-party game, font or sprite asset is used,
// and nothing reproduces any film, novel or franchise design.
import { OFFICE_COLS, OFFICE_LAYOUT, OFFICE_ROWS, type Facing } from "@/app-shell/agentOfficeMap.js";

export type Ctx = CanvasRenderingContext2D;

// ── Palette ──────────────────────────────────────────────────────────────────────────────────

const DAY = {
  outline: "#050608",
  space: "#050608",
  spaceGlow: "#14305c",
  hullTrim: "#747d89",
  hullLight: "#a9b0b9",
  floorA: "#e9e8e3",
  floorB: "#e1e0da",
  floorSeam: "#b9bdc3",
  floorLight: "#f7f6f2",
  floorRivet: "#a3a9b1",
  floorShade: "#c9cbcc",
  corridor: "#cdd0d4",
  corridorRib: "#aab0b8",
  guide: "#9fe0ff",
  wallFace: "#f2f1ed",
  wallLight: "#ffffff",
  wallShade: "#d6d6d1",
  wallSeam: "#b9bdc3",
  baseboard: "#747d89",
  ring: "#d9dbde",
  ringLine: "#9aa1ab",
  ringEdge: "#f4f5f6",
  ringRim: "#8a929c",
  star: "#f2f1ed",
  starDim: "#8a929c",
  planet: "#4f7fb8",
  planetLight: "#9cc2ea",
  planetShade: "#26446e",
  moon: "#d8d4c8",
  moonShade: "#8d8a82",
  metal: "#c9ccd1",
  metalDark: "#5c636d",
  metalLight: "#eceef0",
  screen: "#0b1418",
  crt: "#57e08f",
  crtDim: "#2c8a55",
  kiosk: "#7cc4ff",
  kioskDim: "#3d7ac9",
  lightAmber: "#ffb648",
  lightGreen: "#57e08f",
  lightWhite: "#ffffff",
  lightBlue: "#7cc4ff",
  signal: "#c80f24",
  paper: "#f2f1ed",
  tapeA: "#3b4250",
  tapeB: "#c9a24a",
  tapeC: "#4f7fb8",
  tapeD: "#9aa1ab",
  tapeE: "#e1e0da",
  reel: "#d4d6da",
  plant: "#4fae5c",
  plantDark: "#2f7d3e",
  growLight: "#e2ceff",
  cushion: "#ffffff",
  cushionShade: "#dcdcd6",
  cushionDeep: "#b9bdc3",
  check: "#57e08f",
  pcb: "#2f7d3e",
  copper: "#d08a4f",
  shadow: "rgba(5, 6, 8, 0.2)",
  shadowCore: "rgba(5, 6, 8, 0.36)",
};
export type Palette = typeof DAY;

/** Night cycle: each day colour mixed towards a deep blue-black, light sources kept bright. */
export const NIGHT_TINT = [10, 14, 32] as const;
const KEEP_BRIGHT = new Set<keyof Palette>([
  "space",
  "star",
  "planet",
  "planetLight",
  "planetShade",
  "moon",
  "moonShade",
  "screen",
  "crt",
  "crtDim",
  "kiosk",
  "kioskDim",
  "lightAmber",
  "lightGreen",
  "lightWhite",
  "lightBlue",
  "guide",
  "signal",
  "check",
  "growLight",
  "shadow",
  "shadowCore",
  "spaceGlow",
]);

export function mixHex(hex: string, tint: readonly [number, number, number], amount: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const mix = (c: number, t: number) => Math.round(c + (t - c) * amount);
  return `#${[mix(r, tint[0]), mix(g, tint[1]), mix(b, tint[2])].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

const NIGHT: Palette = (() => {
  const night = { ...DAY };
  for (const key of Object.keys(DAY) as (keyof Palette)[]) {
    const value = DAY[key];
    if (KEEP_BRIGHT.has(key) || !value.startsWith("#")) continue;
    night[key] = mixHex(value, NIGHT_TINT, 0.56);
  }
  night.shadow = "rgba(0, 0, 8, 0.32)";
  night.shadowCore = "rgba(0, 0, 8, 0.5)";
  return night;
})();

export function officePalette(night: boolean): Palette {
  return night ? NIGHT : DAY;
}

/** True for the night-cycle palette (glows are added only there). */
export function isNightPalette(p: Palette): boolean {
  return p === NIGHT;
}

// ── Primitives ───────────────────────────────────────────────────────────────────────────────

export function rect(ctx: Ctx, color: string, x: number, y: number, w: number, h: number) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

/** 4x4 ordered-dither thresholds (Bayer), 0-15: SNES-era shading used a pattern like this instead of blended colours. */
export const BAYER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5] as const;

/** Fills the pixels of a rectangle whose Bayer threshold is below `density` (0 to 1) with one flat colour. */
export function ditherFill(ctx: Ctx, color: string, x: number, y: number, w: number, h: number, density: number) {
  if (density <= 0) return;
  const level = Math.min(16, Math.round(density * 16));
  ctx.fillStyle = color;
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      if (BAYER_4[((y + row) & 3) * 4 + ((x + col) & 3)]! < level) ctx.fillRect(x + col, y + row, 1, 1);
    }
  }
}

/** A filled ellipse drawn as pixel rows (crisp edges at any scale). */
export function ellipse(ctx: Ctx, color: string, cx: number, cy: number, rx: number, ry: number) {
  ctx.fillStyle = color;
  for (let row = -ry; row <= ry; row += 1) {
    const half = Math.round(rx * Math.sqrt(Math.max(0, 1 - ((row + (row < 0 ? 0.5 : -0.5)) / (ry + 0.5)) ** 2)));
    if (half > 0) ctx.fillRect(Math.round(cx - half), Math.round(cy + row), half * 2, 1);
  }
}

/** A rectangle with pixel-rounded corners of radius 1 or 2. */
export function rounded(ctx: Ctx, color: string, x: number, y: number, w: number, h: number, radius: 1 | 2 = 1) {
  ctx.fillStyle = color;
  ctx.fillRect(x + radius, y, w - radius * 2, h);
  ctx.fillRect(x, y + radius, w, h - radius * 2);
  if (radius === 2) {
    ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
  }
}

/** Draws a template whose characters map to colours ("." is transparent). */
export function drawTemplate(ctx: Ctx, rows: readonly string[], colors: Readonly<Record<string, string>>, x: number, y: number, mirror = false) {
  for (let row = 0; row < rows.length; row += 1) {
    const line = rows[row]!;
    for (let col = 0; col < line.length; col += 1) {
      const color = colors[line[col]!];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x + (mirror ? line.length - 1 - col : col), y + row, 1, 1);
    }
  }
}

export const tileAt = (x: number, y: number) => (x < 0 || y < 0 || x >= OFFICE_COLS || y >= OFFICE_ROWS ? "W" : OFFICE_LAYOUT[y]![x]!);

/** Deterministic pseudo-random value in [0, 1) for star placement. */
export function noise(a: number, b: number): number {
  const v = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

/** Stars inside a rectangle; at night the bright ones gain a soft glow. */
export function starfield(ctx: Ctx, p: Palette, x: number, y: number, w: number, h: number, seed: number) {
  // A dithered gradient sky: a deep blue glow thickens towards the bottom of the window.
  for (let row = 0; row < h; row += 1) ditherFill(ctx, p.spaceGlow, x, y + row, w, 1, (row / Math.max(1, h - 1)) * 0.75);
  const count = Math.max(1, Math.round((w * h) / 34));
  for (let i = 0; i < count; i += 1) {
    const sx = x + Math.floor(noise(seed, i) * w);
    const sy = y + Math.floor(noise(i, seed + 7) * h);
    const bright = noise(seed + i, 3) > 0.62;
    rect(ctx, bright ? p.star : p.starDim, sx, sy, 1, 1);
    if (bright && isNightPalette(p) && sx > x && sy > y && sx < x + w - 1 && sy < y + h - 1) {
      const glow = mixHex(p.star, [5, 6, 8], 0.62);
      rect(ctx, glow, sx - 1, sy, 1, 1);
      rect(ctx, glow, sx + 1, sy, 1, 1);
      rect(ctx, glow, sx, sy - 1, 1, 1);
      rect(ctx, glow, sx, sy + 1, 1, 1);
    }
  }
}

/** Soft contact shadow on the floor under a prop. */
export function groundShadow(ctx: Ctx, p: Palette, x: number, y: number, w: number) {
  // A darker core with a dithered fringe, so the shadow softens without blended edges.
  ctx.fillStyle = p.shadowCore;
  ctx.fillRect(x + 2, y, Math.max(1, w - 4), 1);
  ditherFill(ctx, p.shadow, x, y, w, 1, 0.5);
  ditherFill(ctx, p.shadow, x, y + 1, w, 1, 0.5);
  ctx.fillStyle = p.shadow;
  ctx.fillRect(x + 1, y + 1, Math.max(1, w - 2), 1);
}

// ── Sprites: three-quarter view crew in generic jumpsuits ────────────────────────────────────

// Colour keys: o outline, h hair, H hair highlight, s skin, S skin shade, e eye, c suit, C suit highlight, p suit shade,
// w collar, d belt, b boot. A sprite stays within these twelve colours (a limited palette, as on 16-bit consoles).
const HEAD_DOWN = [
  "................",
  "....oooooooo....",
  "...oHHhhhhhho...",
  "...ohhhhhhhho...",
  "...ohssssssho...",
  "...osesssseso...",
  "...ossssssSSo...",
  "....oossSSoo....",
];
const HEAD_UP = [
  "................",
  "....oooooooo....",
  "...oHHhhhhhho...",
  "...ohhhhhhhho...",
  "...ohhhhhhhho...",
  "...ohhhhhhhho...",
  "...ohhhhhhhho...",
  "....oohhhhoo....",
];
const HEAD_SIDE = [
  "................",
  "....oooooooo....",
  "...oHHhhhhhho...",
  "...ohhhhhhhho...",
  "...osssshhhho...",
  "...oesssshhho...",
  "...osssssshho...",
  "....oossssoo....",
];
// Jumpsuit: a white collar, a chest badge, a silver belt; suit and legs share one colour.
const BODY_FRONT = ["...ocwwwwwwco...", "..oscwCCccccso..", "..osCCccccccso..", "..oocddddddcoo..", "...oppppppppo..."];
const BODY_BACK = ["...ocwwwwwwco...", "..osCCccccccso..", "..osccccccccso..", "..oocddddddcoo..", "...oppppppppo..."];
const BODY_SIDE = ["....ocwwwwco....", "....occccsco....", "....occccsco....", "....ocddddco....", "....oppppppo...."];
const LEGS_FRONT = [
  ["...opppoopppo...", "..obbbo..obbbo.."],
  ["...oppo..oppo...", "..obbbo...obbo.."],
  ["...oppo..oppo...", "...obbo..obbbo.."],
];
const LEGS_SIDE = [
  ["....oppppppo....", "....obbo.obbo..."],
  ["...opppo.oppo...", "..obbbo...obbo.."],
  ["....oppopppo....", "....obbobbbo...."],
];

/** All sprite templates (exported for the row test that checks every row is 16 pixels). */
export const SPRITE_TEMPLATES = { HEAD_DOWN, HEAD_UP, HEAD_SIDE, BODY_FRONT, BODY_BACK, BODY_SIDE, LEGS_FRONT, LEGS_SIDE };

/** 16x16 character rows for a facing and walk frame (0 standing, 1/2 steps). */
export function spriteRows(facing: Facing, frame: 0 | 1 | 2): string[] {
  const side = facing === "left" || facing === "right";
  const head = facing === "up" ? HEAD_UP : side ? HEAD_SIDE : HEAD_DOWN;
  const body = side ? BODY_SIDE : facing === "up" ? BODY_BACK : BODY_FRONT;
  const legs = (side ? LEGS_SIDE : LEGS_FRONT)[frame]!;
  return [...head, ...body, ...legs, "................"];
}

const SKINS = ["#f2c9a0", "#d9a273", "#a8714a", "#7a4e33"] as const;
const HAIRS = ["#3b2a20", "#7a4a21", "#22242a", "#b5522f", "#e0c070", "#5b6472"] as const;

function hashOf(key: string): number {
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) | 0;
  return Math.abs(hash);
}

export interface SpriteLook {
  key: string;
  shirt: string;
}

/** The colour key of one crew member's sprite (see the template legend above). */
export function spriteColors(look: SpriteLook, night: boolean): Record<string, string> {
  const p = officePalette(night);
  const hash = hashOf(look.key);
  const base = look.shirt.startsWith("#") && look.shirt.length === 7 ? look.shirt : "#888888";
  const suit = night ? mixHex(base, NIGHT_TINT, 0.3) : base;
  const tone = (hex: string) => (night ? mixHex(hex, NIGHT_TINT, 0.3) : hex);
  return {
    o: p.outline,
    h: tone(HAIRS[hash % HAIRS.length]!),
    H: tone(mixHex(HAIRS[hash % HAIRS.length]!, [255, 255, 255], 0.28)),
    s: tone(SKINS[(hash >> 3) % SKINS.length]!),
    S: tone(mixHex(SKINS[(hash >> 3) % SKINS.length]!, [40, 20, 20], 0.22)),
    C: night ? mixHex(base, [255, 255, 255], 0.12) : mixHex(base, [255, 255, 255], 0.28),
    e: p.outline,
    c: suit,
    w: tone("#f2f1ed"),
    d: tone("#a9b0b9"),
    p: mixHex(suit, [5, 6, 8], 0.18),
    b: tone("#5c636d"),
  };
}

/** Draws one crew member with feet at world (x, y + 16); `bob` lifts it a pixel. */
export function drawSprite(ctx: Ctx, look: SpriteLook, facing: Facing, frame: 0 | 1 | 2, x: number, y: number, night: boolean, bob = 0) {
  const p = officePalette(night);
  const colors = spriteColors(look, night);
  // Ground shadow: a darker core with a dithered fringe.
  ctx.fillStyle = p.shadowCore;
  ctx.fillRect(x + 5, y + 14, 6, 1);
  ditherFill(ctx, p.shadow, x + 3, y + 14, 10, 2, 0.5);
  ctx.fillStyle = p.shadow;
  ctx.fillRect(x + 4, y + 15, 8, 1);
  drawTemplate(ctx, spriteRows(facing, frame), colors, x, y - bob, facing === "right");
}

/** The small hover/focus marker above a sprite. */
export function officeMarkerColor(night: boolean): string {
  return night ? "#f2f1ed" : "#050608";
}
