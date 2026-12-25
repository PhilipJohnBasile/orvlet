// Agent Office polish layer (specs/agent-office.md, "Late 16-bit polish"): per-role outfits, work/think/celebrate poses and
// idle details drawn over the crew sprites, plus ambient motion (monitor flicker, blinking lights, steam) drawn over the
// station props. All art is original and drawn in code. Every function takes the animation tick; with reduced motion the
// scene passes tick 0 and `animate` false, so the pose is static and nothing blinks.
import { OFFICE_COLS, OFFICE_ROWS, OFFICE_TILE, type Facing } from "@/app-shell/agentOfficeMap.js";
import type { AgentOfficeOccupant } from "@/app-shell/agentOfficeModel.js";
import {
  drawTemplate,
  noise,
  rect,
  spriteColors,
  tileAt,
  officePalette,
  type Ctx,
  type Palette,
} from "@/app-shell/agentOfficePixelArt.js";

export type OutfitKind = "hardhat" | "visor" | "glasses" | "headset" | "cap";
const OUTFITS: readonly OutfitKind[] = ["hardhat", "visor", "glasses", "headset", "cap"];

/** The outfit of a crew member, from the real role text when it names one and from a stable hash otherwise. */
export function outfitFor(role: string, key: string): OutfitKind {
  const text = role.toLowerCase();
  if (/debug|fix|test|repair|build/u.test(text)) return "hardhat";
  if (/research|plan|analy|survey/u.test(text)) return "visor";
  if (/review|verif|audit|check|critic/u.test(text)) return "glasses";
  if (/code|implement|write|edit|work/u.test(text)) return "headset";
  if (/explor|search|scout|find/u.test(text)) return "cap";
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) | 0;
  return OUTFITS[Math.abs(hash) % OUTFITS.length]!;
}

const HAT = { a: "#e0a020", A: "#ffd060", n: "#4f7fb8", N: "#26446e", v: "#57e08f", V: "#b9ffd6", d: "#3b4250", m: "#c9ccd1", l: "#9fe0ff", o: "#050608" } as const;
const KEEP_BRIGHT = new Set(["v", "V", "l"]);

function shade(hex: string, night: boolean): string {
  if (!night || !hex.startsWith("#")) return hex;
  const n = Number.parseInt(hex.slice(1), 16);
  const mix = (c: number, t: number) => Math.round(c + (t - c) * 0.3);
  return `#${[mix((n >> 16) & 255, 10), mix((n >> 8) & 255, 14), mix(n & 255, 32)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

// 16 px wide overlays placed at the sprite's origin (rows 0-7 are the head).
const OVERLAYS: Record<OutfitKind, { front: string[]; offset: number; side?: string[] }> = {
  hardhat: {
    offset: 1,
    front: ["....oaaaaaao....", "...oAAaaaaaao...", "..oaaaaaaaaaao.."],
    side: ["....oaaaaaao....", "...oAAaaaaaao...", "..oaaaaaaaaaao.."],
  },
  cap: {
    offset: 1,
    front: ["....onnnnnno....", "...onnnnnnnno...", "...oNNNNNNNNo..."],
    side: ["....onnnnnno....", "...onnnnnnnno...", "...oNNNNNNNNNo.."],
  },
  visor: {
    offset: 4,
    front: ["...ovvvvvvvvo...", "...oVvvvvvvvo..."],
    side: ["...ovvv.........", "...oVvv........."],
  },
  glasses: {
    offset: 4,
    front: ["...ollo..ollo...", "...oloooooolo..."],
    side: ["...oll..........", "...olo.........."],
  },
  headset: {
    offset: 1,
    front: ["....oddddddo....", "...d........d...", "..dd........dd..", "..dd........dd..", "..dd....mmm.dd.."],
    side: ["....oddddddo....", "........d.......", ".......dd.......", ".......dd......."],
  },
};

/** Draws the outfit of a crew member over its head (feet at y + 16, as drawSprite). */
export function drawOutfit(ctx: Ctx, kind: OutfitKind, facing: Facing, x: number, y: number, night: boolean): void {
  const overlay = OVERLAYS[kind];
  const side = facing === "left" || facing === "right";
  const rows = side ? (overlay.side ?? overlay.front) : facing === "up" && (kind === "visor" || kind === "glasses") ? [] : overlay.front;
  if (rows.length === 0) return;
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(HAT)) colors[key] = KEEP_BRIGHT.has(key) ? value : shade(value, night);
  drawTemplate(ctx, rows, colors, x, y + overlay.offset, facing === "right");
}

export interface PoseInput {
  zone: AgentOfficeOccupant["zone"];
  arrived: boolean;
  facing: Facing;
  key: string;
  shirt: string;
}

/** Work, think and celebrate poses, a blink and small idle details. `tick` advances at the sprite frame rate. */
export function drawPose(ctx: Ctx, pose: PoseInput, x: number, y: number, night: boolean, tick: number, animate: boolean): void {
  if (!pose.arrived) return;
  const colors = spriteColors({ key: pose.key, shirt: pose.shirt }, night);
  const skin = colors.s!;
  const suit = colors.c!;
  const t = animate ? tick : 0;
  if (pose.zone === "working") {
    // Typing: the hands (seen from the front) or the elbows (seen from behind) alternate on the keys.
    const a = t % 2;
    if (pose.facing === "up") {
      rect(ctx, suit, x + 2, y + 9 + a, 1, 2);
      rect(ctx, suit, x + 13, y + 10 - a, 1, 2);
    } else {
      rect(ctx, skin, x + 5, y + 11 + a, 2, 1);
      rect(ctx, skin, x + 9, y + 12 - a, 2, 1);
    }
  } else if (pose.zone === "waiting") {
    // Thinking: a hand at the chin.
    if (pose.facing !== "up") {
      rect(ctx, skin, x + 9, y + 7, 2, 1);
      rect(ctx, skin, x + 10, y + 8, 1, 2);
      rect(ctx, suit, x + 11, y + 10, 1, 1);
    }
  } else if (pose.zone === "done") {
    // Celebrating: both arms up, a hop and a twinkle.
    const up = t % 4 < 2;
    rect(ctx, skin, x + 2, y + (up ? 3 : 5), 1, 3);
    rect(ctx, skin, x + 13, y + (up ? 3 : 5), 1, 3);
    rect(ctx, suit, x + 2, y + (up ? 6 : 8), 1, 2);
    rect(ctx, suit, x + 13, y + (up ? 6 : 8), 1, 2);
    const sparkle = t % 2 === 0 ? "#ffd060" : "#ffffff";
    rect(ctx, sparkle, x + 0, y + 1, 1, 1);
    rect(ctx, sparkle, x + 15, y + 2, 1, 1);
    rect(ctx, sparkle, x + 7, y - 1, 1, 1);
  } else if (pose.zone === "blocked") {
    // A sweat drop that slides down the temple.
    rect(ctx, "#7cc4ff", x + 12, y + 2 + (t % 4 < 2 ? 0 : 1), 1, 2);
  }
  // Blinking: the eyes close for one frame in about twenty.
  if (animate && pose.facing === "down" && tick % 22 === 0) {
    rect(ctx, skin, x + 5, y + 5, 1, 1);
    rect(ctx, skin, x + 10, y + 5, 1, 1);
  }
}

// ── Ambient motion over the station props ────────────────────────────────────────────────────

/** Monitor flicker, blinking lights and steam. With `animate` false the same pixels are drawn in their resting state. */
export function drawAmbient(ctx: Ctx, p: Palette, tick: number, animate: boolean): void {
  const t = animate ? tick : 0;
  for (let ty = 0; ty < OFFICE_ROWS; ty += 1) {
    for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
      const kind = tileAt(tx, ty);
      const x = tx * OFFICE_TILE;
      const y = ty * OFFICE_TILE;
      if (kind === "D") {
        // Workstation monitor: a scan line sweeps the glass and a cursor blinks.
        const line = (t + tx * 3) % 10;
        if (animate && line < 5) rect(ctx, p.kiosk, x + 5, y - 3 + line, 6, 1);
        if (animate && t % 6 < 3) rect(ctx, p.lightWhite, x + 10, y - 1, 1, 1);
      } else if (kind === "C") {
        // Console bank: the screen flickers and the lights take turns.
        if (animate && (t + tx) % 7 === 0) rect(ctx, p.crtDim, x + 4, y - 4, 7, 1);
        const lights = [p.lightAmber, p.lightGreen, p.lightWhite, p.lightBlue];
        for (let i = 0; i < 5; i += 1) {
          const on = !animate || (t + i + tx) % 5 !== 0;
          rect(ctx, on ? lights[(tx + i) % lights.length]! : p.metalDark, x + 2 + i * 3, y + 10, 1, 1);
        }
      } else if (kind === "L") {
        if (animate && (t + ty) % 8 < 4) rect(ctx, p.lightAmber, x + 10, y + 5, 1, 1);
        else rect(ctx, p.metalDark, x + 10, y + 5, 1, 1);
      } else if (kind === "T" && tx !== 3) {
        // A mug on the reading table with a wisp of steam.
        rect(ctx, p.metalLight, x + 11, y + 5, 3, 3);
        rect(ctx, p.metalDark, x + 12, y + 6, 1, 1);
        if (animate) {
          const phase = Math.floor(t / 3) % 4;
          rect(ctx, p.lightWhite, x + 12 + (phase % 2), y + 3 - (phase >> 1), 1, 1);
          rect(ctx, p.starDim, x + 12 + ((phase + 1) % 2), y + 1 - (phase >> 1), 1, 1);
        }
      }
    }
  }
}

/** Resting palette helper for the scene (kept here so the scene imports one polish module). */
export const polishPalette = officePalette;

function withAlpha(hex: string, alpha: number): string {
  if (!hex.startsWith("#")) return hex;
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Floor texture: a few deterministic scuffs per plate so deck plates are not flat (static layer). */
export function drawFloorTexture(ctx: Ctx, p: Palette, tx: number, ty: number): void {
  const x = tx * OFFICE_TILE;
  const y = ty * OFFICE_TILE;
  for (let i = 0; i < 2; i += 1) {
    const sx = Math.floor(noise(tx * 7 + i, ty * 13) * 12) + 2;
    const sy = Math.floor(noise(tx * 5, ty * 11 + i) * 12) + 2;
    rect(ctx, i === 0 ? p.floorShade : p.floorLight, x + sx, y + sy, 2, 1);
  }
}

/** A banded deck gradient: four flat bands that darken towards the near hull, each joined by a two-row checkerboard step. */
export function drawDeckGradient(ctx: Ctx, color: string, top: number, bottom: number, width: number): void {
  const bands = [0, 0.05, 0.1, 0.15];
  const bandHeight = (bottom - top) / bands.length;
  for (let index = 1; index < bands.length; index += 1) {
    const from = Math.round(top + bandHeight * index);
    ctx.fillStyle = withAlpha(color, bands[index]!);
    ctx.fillRect(0, from + 2, width, Math.round(bandHeight) - 2);
    // The step into the band: a checkerboard of the band colour over two rows.
    for (let row = 0; row < 2; row += 1) {
      for (let px = row % 2; px < width; px += 2) ctx.fillRect(px, from + row, 1, 1);
    }
  }
}

/** A light pool: a wide checkerboard halo and a solid inner glow, both flat translucent colour (static layer). */
export function drawLightPool(ctx: Ctx, color: string, cx: number, cy: number, rx: number, ry: number, strength: number): void {
  const halo = withAlpha(color, Math.min(1, strength * 0.35));
  const core = withAlpha(color, Math.min(1, strength * 0.5));
  for (let dy = -ry; dy <= ry; dy += 1) {
    for (let dx = -rx; dx <= rx; dx += 1) {
      const d = Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2);
      if (d >= 1) continue;
      const px = cx + dx;
      const py = cy + dy;
      if (d < 0.55) {
        ctx.fillStyle = core;
        ctx.fillRect(px, py, 1, 1);
      } else if (((px + py) & 1) === 0) {
        ctx.fillStyle = halo;
        ctx.fillRect(px, py, 1, 1);
      }
    }
  }
}
