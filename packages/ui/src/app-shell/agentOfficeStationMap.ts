// Agent Office station background (specs/agent-office.md, "Scene"): the static layer of the
// three-quarter view deck (floor plates, ring-corridor plates, the briefing ring platform, the
// back wall with its portholes, archive, kiosks and airlock hatch, the side bulkheads and the
// near hull). Original art drawn in code; callers cache it in an offscreen canvas.
import { drawDeckGradient, drawFloorTexture, drawLightPool } from "@/app-shell/agentOfficePolish.js";
import { OFFICE_COLS, OFFICE_HEIGHT, OFFICE_ROWS, OFFICE_TILE, OFFICE_WIDTH } from "@/app-shell/agentOfficeMap.js";
import {
  NIGHT_TINT,
  drawTemplate,
  ellipse,
  isNightPalette,
  mixHex,
  officePalette,
  rect,
  rounded,
  starfield,
  tileAt,
  type Ctx,
  type Palette,
} from "@/app-shell/agentOfficePixelArt.js";

function floor(ctx: Ctx, p: Palette, tx: number, ty: number) {
  const x = tx * OFFICE_TILE;
  const y = ty * OFFICE_TILE;
  if (ty === 4 || ty === 10) {
    // Ring-corridor plates: transverse ribs and a line of guide lights along the walkway.
    rect(ctx, p.corridor, x, y, 16, 16);
    rect(ctx, p.floorSeam, x, y, 16, 1);
    rect(ctx, p.floorLight, x, y + 1, 16, 1);
    rect(ctx, p.floorSeam, x, y + 15, 16, 1);
    for (const rib of [1, 5, 9, 13]) rect(ctx, p.corridorRib, x + rib, y + 3, 1, 10);
    rect(ctx, p.guide, x + 3, y + 7, 2, 2);
    rect(ctx, p.guide, x + 11, y + 7, 2, 2);
    if (isNightPalette(p)) {
      const glow = mixHex(p.guide, NIGHT_TINT, 0.6);
      rect(ctx, glow, x + 2, y + 7, 1, 2);
      rect(ctx, glow, x + 5, y + 7, 1, 2);
      rect(ctx, glow, x + 10, y + 7, 1, 2);
      rect(ctx, glow, x + 13, y + 7, 1, 2);
    }
    return;
  }
  // Modular deck panels: a highlight edge, a seam edge and four corner rivets.
  rect(ctx, (tx + ty) % 2 === 0 ? p.floorA : p.floorB, x, y, 16, 16);
  rect(ctx, p.floorLight, x, y, 15, 1);
  rect(ctx, p.floorLight, x, y, 1, 15);
  rect(ctx, p.floorSeam, x + 15, y, 1, 16);
  rect(ctx, p.floorSeam, x, y + 15, 16, 1);
  for (const [rx, ry] of [
    [2, 2],
    [12, 2],
    [2, 12],
    [12, 12],
  ] as const)
    rect(ctx, p.floorRivet, x + rx, y + ry, 1, 1);
  drawFloorTexture(ctx, p, tx, ty);
}

/** The briefing ring platform, a raised disc under the round table (drawn once, per pixel). */
function ringPlatform(ctx: Ctx, p: Palette) {
  const cx = 176;
  const cy = 124;
  const rx = 31;
  const ry = 25;
  for (let py = 80; py < 160; py += 1) {
    for (let px = 144; px < 208; px += 1) {
      const dx = (px + 0.5 - cx) / rx;
      const dy = (py + 0.5 - cy) / ry;
      const n = Math.sqrt(dx * dx + dy * dy);
      let color: string | null = null;
      if (n <= 1) {
        color = n > 0.95 ? p.ringEdge : Math.abs(n - 0.7) < 0.035 ? p.ringLine : p.ring;
        const segment = (Math.atan2(dy, dx) + Math.PI) / (Math.PI / 4);
        if (Math.abs(n - 0.84) < 0.05 && Math.abs(segment - Math.round(segment)) < 0.07) color = p.guide;
      } else if (dy > 0 && Math.sqrt(dx * dx + ((py + 0.5 - cy - 3) / ry) ** 2) <= 1) {
        color = p.ringRim; // the platform's front face
      }
      if (color) rect(ctx, color, px, py, 1, 1);
    }
  }
  ctx.fillStyle = p.shadow;
  for (let px = 150; px < 202; px += 1) {
    const dx = (px + 0.5 - cx) / rx;
    const h = Math.round(ry * Math.sqrt(Math.max(0, 1 - dx * dx)));
    if (h > 0) ctx.fillRect(px, cy + h + 3, 1, 1);
  }
}

/** Back wall face (rows 0-1): ceiling trim, modular white panels, a curved foot and baseboard. */
function backWall(ctx: Ctx, p: Palette, tx: number) {
  const x = tx * OFFICE_TILE;
  rect(ctx, p.space, x, 0, 16, 4);
  starfield(ctx, p, x, 0, 16, 3, tx + 1);
  rect(ctx, p.hullTrim, x, 4, 16, 1);
  rect(ctx, p.hullLight, x, 5, 16, 1);
  rect(ctx, p.wallLight, x, 6, 16, 2);
  rect(ctx, p.wallFace, x, 8, 16, 16);
  rect(ctx, p.wallShade, x, 24, 16, 4); // the bulkhead curves out towards the deck
  rect(ctx, p.wallSeam, x, 17, 16, 1);
  rect(ctx, p.wallSeam, x + 15, 6, 1, 22);
  rect(ctx, p.wallLight, x, 6, 1, 22);
  rect(ctx, p.floorRivet, x + 3, 9, 1, 1);
  rect(ctx, p.floorRivet, x + 12, 9, 1, 1);
  rect(ctx, p.baseboard, x, 28, 16, 3);
  rect(ctx, p.metalDark, x, 31, 16, 1);
  // Wall texture and a wall lamp every fifth panel, with its light pool on the wall below.
  rect(ctx, p.hullTrim, x, 18, 16, 1);
  if (tx % 5 === 2) {
    rect(ctx, p.metalDark, x + 6, 10, 4, 5);
    rect(ctx, p.lightAmber, x + 7, 11, 2, 3);
    drawLightPool(ctx, p.lightAmber, x + 8, 21, 7, 5, 0.5);
  }
  if (tx === 0 || tx === OFFICE_COLS - 1) {
    // Curved corner bulkhead: shading that bends the wall into the side hull.
    const edge = tx === 0 ? x : x + 10;
    for (let i = 0; i < 6; i += 1) rect(ctx, mixHex(p.wallShade, [5, 6, 8], 0.08 * (tx === 0 ? 6 - i : i + 1)), edge + i, 6, 1, 22);
  }
}

function porthole(ctx: Ctx, p: Palette, x: number, w: number, view: "moon" | "planet") {
  // A wide observation window spanning two wall tiles.
  rounded(ctx, p.metalDark, x, 8, w, 20, 2);
  rounded(ctx, p.hullLight, x + 1, 9, w - 2, 18, 2);
  rect(ctx, p.space, x + 3, 11, w - 6, 14);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + 3, 11, w - 6, 14);
  ctx.clip();
  starfield(ctx, p, x + 3, 11, w - 6, 14, x);
  if (view === "moon") {
    ellipse(ctx, p.moonShade, x + 21, 16, 3, 3);
    ellipse(ctx, p.moon, x + 20, 15, 3, 3);
    rect(ctx, p.moonShade, x + 19, 15, 1, 1);
  } else {
    ellipse(ctx, p.planetShade, x + 18, 30, 13, 11);
    ellipse(ctx, p.planet, x + 17, 29, 12, 10);
    rect(ctx, p.planetLight, x + 9, 22, 10, 1);
    rect(ctx, p.planetLight, x + 7, 24, 5, 1);
    rect(ctx, p.planetShade, x + 15, 25, 9, 1);
  }
  ctx.restore();
  rect(ctx, p.metalLight, x + 3, 11, w - 6, 1); // glass glint
  rect(ctx, p.hullLight, x + w / 2 - 1, 9, 2, 18); // centre mullion
  rect(ctx, p.metalDark, x + w / 2, 11, 1, 14);
}

function backWallObject(ctx: Ctx, p: Palette, tx: number) {
  const x = tx * OFFICE_TILE;
  const kind = tileAt(tx, 1);
  switch (kind) {
    case "B": {
      // Data archive: tall cabinets of tape reels and cartridges.
      rect(ctx, p.metal, x, 6, 16, 2); // cabinet top face
      rect(ctx, p.metalDark, x, 8, 16, 23);
      rect(ctx, p.hullLight, x, 8, 16, 1);
      rect(ctx, p.screen, x + 1, 10, 14, 9);
      if (tx % 2 === 1) {
        for (const cx of [x + 4, x + 11]) {
          ellipse(ctx, p.reel, cx, 14, 3, 3);
          rect(ctx, p.metalDark, cx - 1, 13, 2, 2);
        }
        rect(ctx, p.tapeA, x + 5, 17, 6, 1);
      } else {
        const tapes = [p.tapeA, p.tapeB, p.tapeC, p.tapeD, p.tapeE];
        for (let i = 0; i < 6; i += 1) rect(ctx, tapes[(tx + i) % tapes.length]!, x + 2 + i * 2, 11, 1, 7);
      }
      const spines = [p.tapeC, p.tapeE, p.tapeB, p.tapeD, p.tapeA];
      rect(ctx, p.screen, x + 1, 21, 14, 7);
      for (let i = 0; i < 7; i += 1) rect(ctx, spines[(tx * 2 + i) % spines.length]!, x + 2 + i * 2, 22, 1, 5);
      rect(ctx, p.lightGreen, x + 2, 29, 1, 1);
      if (tx % 2 === 0) rect(ctx, p.lightAmber, x + 4, 29, 1, 1);
      return;
    }
    case "K":
      // Comms kiosk: a wall terminal with a signal waveform and a keypad shelf.
      rounded(ctx, p.metalDark, x + 1, 9, 14, 17, 1);
      rect(ctx, p.metal, x + 2, 10, 12, 15);
      rect(ctx, p.kioskDim, x + 3, 11, 10, 8);
      rect(ctx, p.kiosk, x + 3, 12, 10, 7);
      drawTemplate(ctx, ["..........", ".w.....w..", "w.w...w.w.", "...w.w...w", "....w....."], { w: p.lightWhite }, x + 3, 13);
      rect(ctx, p.metalLight, x + 2, 21, 12, 2); // keypad shelf top face
      rect(ctx, p.metalDark, x + 2, 23, 12, 2);
      rect(ctx, p.lightBlue, x + 4, 21, 1, 1);
      rect(ctx, p.lightWhite, x + 7, 21, 1, 1);
      rect(ctx, p.lightGreen, x + 10, 21, 1, 1);
      rect(ctx, p.metalDark, x + 7, 6, 1, 3); // antenna stub
      rect(ctx, p.lightWhite, x + 7, 5, 1, 1);
      return;
    case "N": {
      // Airlock hatch over the approvals bench, spanning two tiles; the "!" plate is the signal.
      const left = tileAt(tx - 1, 1) !== "N";
      if (left) {
        rounded(ctx, p.metalDark, x + 1, 8, 30, 23, 2);
        rounded(ctx, p.metal, x + 3, 10, 26, 20, 1);
        rect(ctx, p.metalLight, x + 3, 10, 26, 1);
        rect(ctx, p.metalDark, x + 15, 10, 2, 20); // centre seam
        for (let i = 0; i < 4; i += 1) rect(ctx, p.hullTrim, x + 5 + i * 6, 26, 3, 2); // floor-sill markings
        ellipse(ctx, p.metalDark, x + 9, 16, 3, 3);
        ellipse(ctx, p.space, x + 9, 16, 2, 2);
        rect(ctx, p.star, x + 9, 15, 1, 1);
      } else {
        rect(ctx, p.paper, x + 4, 12, 7, 10);
        rect(ctx, p.metalDark, x + 4, 22, 7, 1);
        rect(ctx, p.signal, x + 7, 13, 2, 5);
        rect(ctx, p.signal, x + 7, 19, 2, 2);
      }
      return;
    }
    case "w": {
      const left = tileAt(tx - 1, 1) !== "w";
      if (left) porthole(ctx, p, x + 1, 30, tx < 10 ? "moon" : "planet");
      return;
    }
    case "W":
      if (tx === 11) {
        // Ventilation grille.
        rect(ctx, p.metalDark, x + 3, 11, 10, 9);
        for (let i = 0; i < 4; i += 1) rect(ctx, p.metal, x + 4, 12 + i * 2, 8, 1);
      } else if (tx === 14) {
        // Intercom panel with three indicator lights.
        rect(ctx, p.metalDark, x + 4, 11, 8, 12);
        rect(ctx, p.metal, x + 5, 12, 6, 10);
        rect(ctx, p.lightGreen, x + 6, 13, 1, 1);
        rect(ctx, p.lightAmber, x + 8, 13, 1, 1);
        rect(ctx, p.lightWhite, x + 10, 13, 1, 1);
        for (let i = 0; i < 3; i += 1) rect(ctx, p.metalDark, x + 6, 16 + i * 2, 4, 1);
      }
      return;
    default:
      return;
  }
}

function frontWall(ctx: Ctx, p: Palette, tx: number) {
  const x = tx * OFFICE_TILE;
  const y = (OFFICE_ROWS - 1) * OFFICE_TILE;
  if (tileAt(tx, OFFICE_ROWS - 1) === "d") {
    // The deck hatch: floor runs out through the open hatch, framed by silver posts.
    floor(ctx, p, tx, OFFICE_ROWS - 1);
    rect(ctx, p.space, x, y + 9, 16, 7);
    starfield(ctx, p, x, y + 10, 16, 6, tx + 40);
    rect(ctx, p.hullTrim, x, y + 8, 16, 1);
    const post = tileAt(tx - 1, OFFICE_ROWS - 1) !== "d" ? x : x + 13;
    rect(ctx, p.metal, post, y, 3, 9);
    rect(ctx, p.metalLight, post, y, 3, 1);
    return;
  }
  // The near wall seen from above: its top cap, then the starfield beyond the cutaway.
  rect(ctx, p.space, x, y, 16, 16);
  starfield(ctx, p, x, y + 5, 16, 11, tx + 20);
  rect(ctx, p.hullLight, x, y, 16, 1);
  rect(ctx, p.metal, x, y + 1, 16, 2);
  rect(ctx, p.hullTrim, x, y + 3, 16, 1);
}

/** The static background (floor, ring platform, back wall, hull); callers cache it. */
export function drawOfficeMap(ctx: Ctx, night: boolean) {
  const p = officePalette(night);
  rect(ctx, p.space, 0, 0, OFFICE_WIDTH, OFFICE_HEIGHT);
  for (let ty = 2; ty < OFFICE_ROWS - 1; ty += 1) {
    for (let tx = 0; tx < OFFICE_COLS; tx += 1) floor(ctx, p, tx, ty);
  }
  // The deck darkens towards the near hull in four bands joined by checkerboard steps (a banded, dithered gradient).
  drawDeckGradient(ctx, p.metalDark, 2 * OFFICE_TILE, (OFFICE_ROWS - 1) * OFFICE_TILE, OFFICE_WIDTH);
  ringPlatform(ctx, p);
  // Light pools: the glow of each workstation, console, planter and the briefing ring on the deck.
  for (let ty = 2; ty < OFFICE_ROWS - 1; ty += 1) {
    for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
      const kind = tileAt(tx, ty);
      const cx = tx * OFFICE_TILE + 8;
      const cy = ty * OFFICE_TILE + 16;
      if (kind === "D") drawLightPool(ctx, p.kiosk, cx, cy, 14, 6, 0.5);
      else if (kind === "C") drawLightPool(ctx, p.crt, cx, cy, 14, 6, 0.4);
      else if (kind === "P") drawLightPool(ctx, p.growLight, cx, cy, 13, 7, 0.5);
    }
  }
  drawLightPool(ctx, p.lightWhite, 176, 126, 38, 28, 0.3);
  // Hatch threshold chevrons on the deck in front of the door.
  for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
    if (tileAt(tx, OFFICE_ROWS - 2) !== "d") continue;
    const x = tx * OFFICE_TILE;
    const y = (OFFICE_ROWS - 2) * OFFICE_TILE;
    drawTemplate(ctx, ["...ss...", "..s..s..", ".s....s.", "s......s"], { s: p.hullTrim }, x + 4, y + 4);
    drawTemplate(ctx, ["...ss...", "..s..s..", ".s....s.", "s......s"], { s: p.hullTrim }, x + 4, y + 9);
  }
  // Side bulkheads: the curved hull walls at both edges of the deck.
  for (const [x, dir] of [
    [0, 1],
    [OFFICE_WIDTH - 3, -1],
  ] as const) {
    for (let i = 0; i < 3; i += 1) rect(ctx, mixHex(p.metal, [5, 6, 8], 0.12 * (dir === 1 ? 3 - i : i + 1)), x + i, 32, 1, (OFFICE_ROWS - 3) * OFFICE_TILE);
  }
  // Shadow cast by the back wall onto the first deck row.
  ctx.fillStyle = p.shadow;
  ctx.fillRect(0, 32, OFFICE_WIDTH, 2);
  // Wall panels first, then the objects on them (two-tile objects span a panel seam).
  for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
    backWall(ctx, p, tx);
    frontWall(ctx, p, tx);
  }
  for (let tx = 0; tx < OFFICE_COLS; tx += 1) backWallObject(ctx, p, tx);
  // Hull beacon lights on the ceiling trim.
  for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
    if (tileAt(tx, 0) !== "c") continue;
    const x = tx * OFFICE_TILE;
    rect(ctx, p.metalDark, x + 3, 1, 10, 3);
    rect(ctx, p.lightGreen, x + 4, 2, 2, 1);
    rect(ctx, p.lightAmber, x + 7, 2, 2, 1);
    rect(ctx, p.lightWhite, x + 10, 2, 2, 1);
  }
}

