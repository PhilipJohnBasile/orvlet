// Agent Office station props (specs/agent-office.md, "Scene"): furniture of the three-quarter
// view deck with a top face, a front face, some height and a contact shadow. Each map row's props
// are drawn into their own layer and interleaved with the crew sprites by feet line, so tall
// props hide whoever stands behind them. Original art drawn in code.
import { OFFICE_COLS, OFFICE_ROWS, OFFICE_TILE } from "@/app-shell/agentOfficeMap.js";
import {
  drawTemplate,
  ellipse,
  groundShadow,
  officePalette,
  rect,
  rounded,
  tileAt,
  type Ctx,
  type Palette,
} from "@/app-shell/agentOfficePixelArt.js";

function drawProp(ctx: Ctx, p: Palette, tx: number, ty: number) {
  const kind = tileAt(tx, ty);
  const x = tx * OFFICE_TILE;
  const y = ty * OFFICE_TILE;
  switch (kind) {
    case "b": {
      // Padded airlock bench.
      const leftEnd = tileAt(tx - 1, ty) !== "b";
      const rightEnd = tileAt(tx + 1, ty) !== "b";
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.cushion, x, y + 5, 16, 5);
      rect(ctx, p.cushionShade, x, y + 10, 16, 3);
      rect(ctx, p.cushionDeep, x, y + 13, 16, 1);
      for (const bx of [3, 8, 13]) rect(ctx, p.cushionDeep, x + bx, y + 7, 1, 1);
      if (leftEnd) {
        rect(ctx, p.metal, x, y + 3, 2, 11);
        rect(ctx, p.metalLight, x, y + 3, 2, 1);
      }
      if (rightEnd) {
        rect(ctx, p.metal, x + 14, y + 3, 2, 11);
        rect(ctx, p.metalLight, x + 14, y + 3, 2, 1);
      }
      return;
    }
    case "T":
      // Archive reading table.
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.cushion, x, y + 3, 16, 6);
      rect(ctx, p.cushionDeep, x, y + 9, 16, 1);
      rect(ctx, p.cushionShade, x, y + 10, 16, 3);
      if (tileAt(tx - 1, ty) !== "T") rect(ctx, p.metal, x + 1, y + 13, 2, 2);
      if (tileAt(tx + 1, ty) !== "T") rect(ctx, p.metal, x + 13, y + 13, 2, 2);
      if (tx === 3) {
        rect(ctx, p.metalDark, x + 3, y + 3, 10, 5);
        rect(ctx, p.screen, x + 4, y + 4, 8, 3);
        rect(ctx, p.crt, x + 5, y + 4, 4, 1);
        rect(ctx, p.crtDim, x + 5, y + 6, 6, 1);
      } else {
        rect(ctx, p.tapeC, x + 5, y + 5, 5, 2);
        rect(ctx, p.tapeB, x + 6, y + 4, 4, 1);
      }
      return;
    case "D":
      // Crew workstation: a molded white desk and a rounded monitor rising above it.
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.cushion, x, y + 6, 16, 4);
      rect(ctx, p.cushionDeep, x, y + 10, 16, 1);
      rect(ctx, p.cushionShade, x, y + 11, 16, 3);
      rect(ctx, p.metal, x + 7, y + 3, 2, 4);
      rounded(ctx, p.cushionDeep, x + 2, y - 6, 12, 10, 2);
      rounded(ctx, p.cushion, x + 2, y - 6, 12, 9, 2);
      rect(ctx, p.screen, x + 4, y - 4, 8, 5);
      rect(ctx, p.kiosk, x + 5, y - 3, 4, 1);
      rect(ctx, p.kioskDim, x + 5, y - 1, 6, 1);
      rect(ctx, p.metal, x + 4, y + 7, 8, 2); // keyboard
      rect(ctx, p.metalDark, x + 5, y + 8, 6, 1);
      return;
    case "C":
      // Terminal console bank: a screen housing, a sloped keyboard deck and rows of lights.
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.metalDark, x + 1, y - 7, 14, 12);
      rect(ctx, p.metal, x + 1, y - 7, 14, 1);
      rect(ctx, p.screen, x + 3, y - 5, 10, 7);
      rect(ctx, p.crt, x + 4, y - 4, 5, 1);
      rect(ctx, p.crtDim, x + 4, y - 2, 7, 1);
      rect(ctx, p.crt, x + 4, y, 2, 1);
      rect(ctx, p.metalLight, x, y + 5, 16, 4); // sloped deck (top face)
      rect(ctx, p.metal, x + 2, y + 6, 12, 2);
      rect(ctx, p.metalDark, x, y + 9, 16, 5); // front face
      {
        const lights = [p.lightAmber, p.lightGreen, p.lightWhite, p.lightBlue];
        for (let i = 0; i < 5; i += 1) rect(ctx, lights[(tx + i) % lights.length]!, x + 2 + i * 3, y + 10, 1, 1);
        for (let i = 0; i < 4; i += 1) rect(ctx, lights[(tx + i + 2) % lights.length]!, x + 3 + i * 3, y + 12, 1, 1);
      }
      return;
    case "R": {
      // Briefing round table, drawn once from its top-left tile.
      if (tileAt(tx - 1, ty) === "R" || tileAt(tx, ty - 1) === "R") return;
      const cx = x + 16;
      const cy = y + 12;
      ellipse(ctx, p.shadow, cx, cy + 15, 11, 3);
      rect(ctx, p.metal, cx - 3, cy + 6, 6, 9); // pedestal
      rect(ctx, p.metalDark, cx + 1, cy + 6, 2, 9);
      ellipse(ctx, p.cushionDeep, cx, cy + 3, 15, 9); // tabletop edge (front face)
      ellipse(ctx, p.cushion, cx, cy, 15, 9); // tabletop (top face)
      ellipse(ctx, p.ringEdge, cx - 2, cy - 2, 9, 4);
      ellipse(ctx, p.cushion, cx, cy, 13, 7);
      rect(ctx, p.metalDark, cx - 6, cy - 3, 12, 6); // inset briefing display
      rect(ctx, p.screen, cx - 5, cy - 2, 10, 4);
      // Briefing text lines and a status square (no round lens shapes).
      rect(ctx, p.kiosk, cx - 4, cy - 1, 2, 2);
      rect(ctx, p.kioskDim, cx - 1, cy - 1, 5, 1);
      rect(ctx, p.kioskDim, cx - 1, cy + 1, 4, 1);
      return;
    }
    case "S": {
      // Padded white lounge seating with a tufted back.
      const leftEnd = tileAt(tx - 1, ty) !== "S";
      const rightEnd = tileAt(tx + 1, ty) !== "S";
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.cushionShade, x, y - 2, 16, 8);
      rect(ctx, p.cushion, x, y - 2, 16, 1);
      for (const bx of [4, 11]) rect(ctx, p.cushionDeep, x + bx, y + 1, 1, 1);
      rect(ctx, p.cushion, x, y + 6, 16, 5);
      rect(ctx, p.cushionDeep, x, y + 11, 16, 1);
      rect(ctx, p.metal, x, y + 12, 16, 2);
      if (leftEnd) {
        rounded(ctx, p.cushionShade, x, y + 2, 3, 12, 1);
        rect(ctx, p.cushion, x, y + 2, 3, 1);
      }
      if (rightEnd) {
        rounded(ctx, p.cushionShade, x + 13, y + 2, 3, 12, 1);
        rect(ctx, p.cushion, x + 13, y + 2, 3, 1);
      }
      return;
    }
    case "P":
      // Hydroponics planter under a grow light.
      groundShadow(ctx, p, x + 1, y + 14, 14);
      rect(ctx, p.metal, x + 2, y, 1, 10);
      rect(ctx, p.metal, x + 13, y, 1, 10);
      rect(ctx, p.metalDark, x + 2, y, 12, 1);
      rect(ctx, p.growLight, x + 3, y + 1, 10, 1);
      drawTemplate(ctx, ["..g..G..g.", ".gGg.gGgG.", "gGgGgGgGgg", ".gGgGg.gG.", "..g.g..g.."], { g: p.plant, G: p.plantDark }, x + 3, y + 4);
      rect(ctx, p.metalLight, x + 2, y + 9, 12, 1);
      rect(ctx, p.metal, x + 2, y + 10, 12, 4);
      rect(ctx, p.lightGreen, x + 4, y + 11, 1, 1);
      return;
    case "L":
      // Wall instrument panel: a tall cabinet with a dial, a trace screen and lights.
      ctx.fillStyle = p.shadow;
      ctx.fillRect(x + 14, y - 4, 2, 18);
      rect(ctx, p.metalLight, x + 2, y - 7, 12, 2); // top face
      rect(ctx, p.metal, x + 2, y - 5, 12, 19); // front face
      rect(ctx, p.metalDark, x + 2, y + 14, 12, 1);
      rect(ctx, p.screen, x + 4, y - 3, 8, 5);
      drawTemplate(ctx, [".gg.....", "g..g..g.", "....gg.g"], { g: p.crt }, x + 4, y - 2);
      ellipse(ctx, p.metalDark, x + 6, y + 6, 2, 2);
      rect(ctx, p.lightWhite, x + 6, y + 5, 1, 2);
      rect(ctx, p.lightAmber, x + 10, y + 5, 1, 1);
      rect(ctx, p.lightGreen, x + 10, y + 7, 1, 1);
      for (let i = 0; i < 3; i += 1) rect(ctx, p.metalDark, x + 4, y + 10 + i * 1, 8, 1);
      return;
    case "H":
      // Engineering bench: a tool board behind, a work top and a drawer front.
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.metalDark, x, y - 6, 16, 10);
      for (let i = 0; i < 4; i += 1) rect(ctx, p.hullTrim, x + 1 + i * 4, y - 4, 1, 1);
      if (tx % 2 === 0) {
        rect(ctx, p.metal, x + 3, y - 3, 1, 5); // screwdriver
        rect(ctx, p.lightAmber, x + 3, y - 3, 1, 2);
        rect(ctx, p.metal, x + 9, y - 3, 4, 1); // spanner
        rect(ctx, p.metal, x + 11, y - 3, 1, 5);
      } else {
        drawTemplate(ctx, [".mm.", "m..m", ".mm."], { m: p.metal }, x + 3, y - 3); // coil
        rect(ctx, p.metal, x + 10, y - 3, 3, 4);
      }
      rect(ctx, p.metalLight, x, y + 4, 16, 5); // work top (top face)
      rect(ctx, p.metal, x, y + 9, 16, 5); // front face
      rect(ctx, p.metalDark, x + 7, y + 11, 2, 1);
      if (tx % 3 === 0) {
        rect(ctx, p.pcb, x + 3, y + 5, 8, 3); // circuit board
        rect(ctx, p.copper, x + 4, y + 6, 1, 1);
        rect(ctx, p.copper, x + 6, y + 5, 1, 1);
        rect(ctx, p.copper, x + 9, y + 7, 1, 1);
      } else if (tx % 3 === 1) {
        rect(ctx, p.metalDark, x + 4, y + 5, 6, 3); // meter
        rect(ctx, p.lightAmber, x + 5, y + 5, 4, 1);
      } else {
        rect(ctx, p.metalDark, x + 3, y + 6, 8, 1); // soldering iron
        rect(ctx, p.copper, x + 11, y + 6, 2, 1);
      }
      return;
    case "Q": {
      // Mission board: a standing display of finished missions.
      const left = tileAt(tx - 1, ty) !== "Q";
      groundShadow(ctx, p, x, y + 14, 16);
      rect(ctx, p.cushion, x, y - 8, 16, 18);
      rect(ctx, p.cushionDeep, x, y + 10, 16, 1);
      rect(ctx, p.screen, left ? x + 2 : x, y - 6, 14, 14);
      if (left) {
        // A mission trajectory: a planet, a dotted transfer arc and the arrival point.
        drawTemplate(
          ctx,
          ["..........w", ".........s.", ".......s...", "pp...s.....", "pps........", "pp........."],
          { s: p.kioskDim, p: p.planet, w: p.lightWhite },
          x + 2,
          y - 4,
        );
        rect(ctx, p.crtDim, x + 3, y + 4, 10, 1);
      } else {
        for (let i = 0; i < 3; i += 1) {
          drawTemplate(ctx, ["...c", "c.c.", ".c.."], { c: p.check }, x + 1, y - 5 + i * 4);
          rect(ctx, p.paper, x + 6, y - 4 + i * 4, 7, 1);
        }
      }
      rect(ctx, p.metal, left ? x + 3 : x + 11, y + 11, 2, 3);
      return;
    }
    default:
      return;
  }
}

/** Sort row of a prop tile: its own row, or the bottom row for the 2x2 round table. */
function propRow(tx: number, ty: number): number | null {
  const kind = tileAt(tx, ty);
  if (!"bTDCRSPLHQ".includes(kind)) return null;
  if (kind === "R") return tileAt(tx - 1, ty) === "R" || tileAt(tx, ty - 1) === "R" ? null : ty + 1;
  return ty;
}

/** Rows that carry props, bottom-up order irrelevant (callers sort by `propRowDepth`). */
export const OFFICE_PROP_ROWS: readonly number[] = (() => {
  const rows = new Set<number>();
  for (let ty = 0; ty < OFFICE_ROWS; ty += 1) for (let tx = 0; tx < OFFICE_COLS; tx += 1) {
    const row = propRow(tx, ty);
    if (row !== null) rows.add(row);
  }
  return [...rows].toSorted((a, b) => a - b);
})();

/** Depth (feet line in world pixels) of a prop row; sprites with deeper feet draw over it. */
export function propRowDepth(row: number): number {
  return (row + 1) * OFFICE_TILE;
}

/** Draws every prop whose sort row is `row` (callers cache each row in its own layer). */
export function drawOfficePropRow(ctx: Ctx, night: boolean, row: number) {
  const p = officePalette(night);
  for (let ty = 0; ty < OFFICE_ROWS; ty += 1) {
    for (let tx = 0; tx < OFFICE_COLS; tx += 1) if (propRow(tx, ty) === row) drawProp(ctx, p, tx, ty);
  }
}

