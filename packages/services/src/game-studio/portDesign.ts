// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- the four per-target game sources (SM83 assembly, GBA C, web core and page) are template data held with the orchestration that builds and runs them, like consoleDebuggerSource.ts. */
// Copyright 2026 Orvlet contributors.
// One design, many targets (specs/game-engine-mode.md, "Game tools for the agent", row 2881): the
// same game design is realised once per target, each with an engine written for that target —
// Swift/Metal on macOS, SM83 assembly on the Game Boy, C on the GBA, and a standalone canvas
// engine for the web — never one shared engine wrapped four ways. Every version is built and run
// here, and the matrix records what each keeps from the design and what it adapts, with the run
// receipt that backs the row.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EmulatorSession, buildDebugRom, captureScreenshot, ensureDebugHarness, loadSymbols, resolveAddress } from "./consoleDebugger.js";
import { buildNativeEngine, runNativeEngineSelfTest, scaffoldNativeEngine } from "./nativeEngine.js";

export interface PortDesign {
  title: string;
  summary: string;
}

export const PORT_DESIGN_TARGETS = ["macos-native", "game-boy", "game-boy-advance", "web"] as const;
export type PortDesignTarget = (typeof PORT_DESIGN_TARGETS)[number];

/** Validate the complete selection before any output or compiler work. */
export function parsePortDesignTargets(value: unknown): PortDesignTarget[] {
  if (value === undefined) return [...PORT_DESIGN_TARGETS];
  if (!Array.isArray(value) || value.length < 1 || value.length > PORT_DESIGN_TARGETS.length) {
    throw new Error("Choose between one and four supported port targets.");
  }
  const selected: PortDesignTarget[] = [];
  for (const target of value) {
    if (typeof target !== "string" || !PORT_DESIGN_TARGETS.includes(target as PortDesignTarget)) {
      throw new Error("Unsupported port target. Choose macos-native, game-boy, game-boy-advance or web.");
    }
    if (selected.includes(target as PortDesignTarget)) throw new Error("Port targets must be unique.");
    selected.push(target as PortDesignTarget);
  }
  return selected;
}

export interface PortTargetResult {
  target: PortDesignTarget;
  engine: string;
  dir: string;
  keeps: string[];
  adapts: string[];
  receipt: Record<string, unknown>;
}

export interface PortMatrix {
  design: PortDesign;
  createdAt: string;
  targets: PortTargetResult[];
}

const GB_ASM = String.raw`; Ember Run for the Game Boy: an original SM83 program written for this design.
; Run right, jump with A, collect the three embers, reach the beacon.
DEF rP1    EQU $FF00
DEF rIF    EQU $FF0F
DEF rLCDC  EQU $FF40
DEF rLY    EQU $FF44
DEF rBGP   EQU $FF47
DEF rOBP0  EQU $FF48
DEF rIE    EQU $FFFF
DEF FLOOR_Y EQU 120

SECTION "vblank", ROM0[$40]
  push af
  ld a, 1
  ld [wVblank], a
  pop af
  reti

SECTION "header", ROM0[$100]
  nop
  jp start
  ds $150 - @, 0

SECTION "main", ROM0[$150]
start:
  di
  ld sp, $FFFE
  call lcd_off
  xor a
  ld [wVblank], a
  ld [wCollected], a
  ld [wWon], a
  ld [wVy], a
  ld [wGemTaken], a
  ld [wGemTaken+1], a
  ld [wGemTaken+2], a
  ld a, 16
  ld [wPlayerX], a
  ld a, FLOOR_Y
  ld [wPlayerY], a
  call load_tiles
  call draw_map
  call clear_oam
  ld a, %11100100
  ldh [rBGP], a
  ldh [rOBP0], a
  call draw_sprites
  ld a, %10010011
  ldh [rLCDC], a
  ld a, 1
  ldh [rIE], a
  xor a
  ldh [rIF], a
  ei
main_loop:
  call read_pad
  call move_player
  call collect
  call draw_sprites
  ld hl, wTicks
  inc [hl]
  jr nz, wait_vblank
  inc hl
  inc [hl]
wait_vblank:
  halt
  ld a, [wVblank]
  and a
  jr z, wait_vblank
  xor a
  ld [wVblank], a
  jp main_loop

lcd_off:
  ldh a, [rLY]
  cp 144
  jr c, lcd_off
  xor a
  ldh [rLCDC], a
  ret

load_tiles:
  ld hl, $8000
  ld de, tiles
  ld b, tiles_end - tiles
.copy
  ld a, [de]
  ld [hl+], a
  inc de
  dec b
  jr nz, .copy
  ret

draw_map:
  ld hl, $9800
.cell
  ld a, h
  cp $9B
  ld a, 0
  jr c, .put
  ld a, 1
.put
  ld [hl+], a
  ld a, h
  cp $9C
  jr nz, .cell
  ret

clear_oam:
  ld hl, $FE00
  ld b, 160
  xor a
.cell
  ld [hl+], a
  dec b
  jr nz, .cell
  ret

; wPad: bit 0 right, bit 1 left, bit 4 A.
read_pad:
  ld a, %00100000
  ldh [rP1], a
  ldh a, [rP1]
  ldh a, [rP1]
  cpl
  and $0F
  ld [wPad], a
  ld a, %00010000
  ldh [rP1], a
  ldh a, [rP1]
  ldh a, [rP1]
  cpl
  and $0F
  swap a
  ld b, a
  ld a, [wPad]
  or b
  ld [wPad], a
  ld a, %00110000
  ldh [rP1], a
  ret

move_player:
  ld a, [wPad]
  ld b, a
  ld a, [wPlayerX]
  bit 0, b
  jr z, .noRight
  cp 152
  jr nc, .noRight
  inc a
.noRight
  bit 1, b
  jr z, .noLeft
  and a
  jr z, .noLeft
  dec a
.noLeft
  ld [wPlayerX], a
  ld a, [wPlayerY]
  cp FLOOR_Y
  jr nz, .air
  bit 4, b
  jr z, .done
  ld a, -6
  ld [wVy], a
.air
  ld a, [wVy]
  ld c, a
  ld a, [wPlayerY]
  add c
  cp FLOOR_Y
  jr c, .fall
  ld a, FLOOR_Y
  push af
  xor a
  ld [wVy], a
  pop af
.fall
  ld [wPlayerY], a
  ld a, [wVy]
  inc a
  cp 6
  jr nc, .done
  ld [wVy], a
.done
  ret

; Collects a gem whose x is within 6 px of the player at floor height; sets wWon at the beacon.
collect:
  ld a, [wPlayerY]
  cp FLOOR_Y - 8
  ret c
  ld a, [wPlayerX]
  ld c, a
  ld hl, gem_xs
  ld de, wGemTaken
  ld b, 3
.gem
  ld a, [de]
  and a
  jr nz, .next
  ld a, [hl]
  sub c
  jr nc, .pos
  cpl
  inc a
.pos
  cp 7
  jr nc, .next
  ld a, 1
  ld [de], a
  ld a, [wCollected]
  inc a
  ld [wCollected], a
.next
  inc hl
  inc de
  dec b
  jr nz, .gem
  ld a, [wCollected]
  cp 3
  ret nz
  ld a, [wPlayerX]
  cp 140
  ret c
  ld a, 1
  ld [wWon], a
  ret

draw_sprites:
  ld hl, $FE00
  ld a, [wPlayerY]
  add 16
  ld [hl+], a
  ld a, [wPlayerX]
  add 8
  ld [hl+], a
  ld a, 2
  ld [hl+], a
  xor a
  ld [hl+], a
  ld de, gem_xs
  ld bc, wGemTaken
  ld a, 3
  ld [wCount], a
.gem
  ld a, [bc]
  and a
  ld a, FLOOR_Y + 16
  jr z, .show
  xor a
.show
  ld [hl+], a
  ld a, [de]
  add 8
  ld [hl+], a
  ld a, 3
  ld [hl+], a
  xor a
  ld [hl+], a
  inc de
  inc bc
  ld a, [wCount]
  dec a
  ld [wCount], a
  jr nz, .gem
  ld a, FLOOR_Y + 16
  ld [hl+], a
  ld a, 148
  ld [hl+], a
  ld a, 4
  ld [hl+], a
  xor a
  ld [hl], a
  ret

gem_xs:
  db 48, 88, 120

tiles:
  ds 16, 0
  dw §33333333
  dw §31113111
  dw §31113111
  dw §33333333
  dw §11311131
  dw §11311131
  dw §33333333
  dw §31113111
  dw §00333300
  dw §03222230
  dw §32112223
  dw §32122223
  dw §32222223
  dw §32222223
  dw §03222230
  dw §00333300
  dw §00033000
  dw §00322300
  dw §03222230
  dw §32211223
  dw §32211223
  dw §03222230
  dw §00322300
  dw §00033000
  dw §33330000
  dw §32223000
  dw §33330000
  dw §00300000
  dw §00300000
  dw §00300000
  dw §00300000
  dw §33333333
tiles_end:

SECTION "vars", WRAM0
wVblank:  ds 1
wPad:     ds 1
wPlayerX: ds 1
wPlayerY: ds 1
wVy:      ds 1
wCollected: ds 1
wWon:     ds 1
wTicks:   ds 2
wCount:   ds 1
wGemTaken: ds 3
`.replaceAll("§", String.fromCharCode(96)); // RGBDS graphics literals start with a backtick, which cannot appear in this literal

const GBA_C = String.raw`// Ember Run for the Game Boy Advance: an original C program written for this design.
// Mode 3 bitmap: run right, jump with A, collect the three embers, reach the beacon.
typedef unsigned short u16;
typedef unsigned int u32;
#define VRAM ((volatile u16 *)0x06000000)
#define REG_DISPCNT (*(volatile u16 *)0x04000000)
#define REG_VCOUNT (*(volatile u16 *)0x04000006)
#define REG_KEYS (*(volatile u16 *)0x04000130)
#define RGB(r, g, b) ((u16)((r) | ((g) << 5) | ((b) << 10)))
volatile unsigned int frame_counter = 0;
volatile unsigned int collected = 0;
volatile unsigned int won = 0;

static void rect(int x, int y, int w, int h, u16 colour) {
  for (int j = y; j < y + h; j++)
    for (int i = x; i < x + w; i++)
      if (i >= 0 && i < 240 && j >= 0 && j < 160) VRAM[j * 240 + i] = colour;
}

int main(void) {
  REG_DISPCNT = 0x0403; // mode 3, background 2 on
  const int floorY = 132;
  const int gems[3] = {64, 120, 168};
  int taken[3] = {0, 0, 0};
  int px = 16, py = floorY, vy = 0;
  for (;;) {
    while (REG_VCOUNT < 160) {}
    while (REG_VCOUNT >= 160) {}
    u16 keys = (u16)~REG_KEYS;
    if ((keys & 0x10) && px < 224) px++;       // Right
    if ((keys & 0x20) && px > 0) px--;         // Left
    if ((keys & 0x01) && py == floorY) vy = -7; // A
    py += vy;
    if (py < floorY) vy++;
    else { py = floorY; vy = 0; }
    for (int i = 0; i < 3; i++) {
      if (!taken[i] && py > floorY - 12) {
        int d = gems[i] - px;
        if (d < 0) d = -d;
        if (d < 8) { taken[i] = 1; collected++; }
      }
    }
    if (collected == 3 && px >= 204) won = 1;
    rect(0, 0, 240, 160, RGB(10, 18, 28));
    rect(0, floorY + 12, 240, 160 - floorY - 12, RGB(14, 22, 10));
    for (int i = 0; i < 3; i++) if (!taken[i]) rect(gems[i], floorY + 2, 8, 8, RGB(31, 26, 4));
    rect(208, floorY - 10, 10, 22, won ? RGB(31, 31, 31) : RGB(8, 28, 16));
    rect(px, py, 10, 12, RGB(31, 16, 6));
    frame_counter++;
  }
}
`;

const WEB_CORE = String.raw`// Ember Run for the web: the simulation core of its own little engine (fixed-step, no library).
export function createGame() {
  return { frame: 0, x: 16, y: 120, vy: 0, collected: 0, won: false, gems: [48, 88, 120], taken: [false, false, false] };
}
export function step(game, input) {
  const floor = 120;
  game.frame += 1;
  if (input.right && game.x < 300) game.x += 1.6;
  if (input.left && game.x > 0) game.x -= 1.6;
  if (input.jump && game.y === floor) game.vy = -7;
  game.y += game.vy;
  if (game.y < floor) game.vy += 0.5; else { game.y = floor; game.vy = 0; }
  game.gems.forEach((gemX, index) => {
    if (!game.taken[index] && Math.abs(gemX * 2 - game.x) < 10 && game.y > floor - 12) {
      game.taken[index] = true;
      game.collected += 1;
    }
  });
  if (game.collected === 3 && game.x >= 280) game.won = true;
  return game;
}
export function digest(game) {
  let hash = 2166136261;
  for (const value of [game.frame, Math.round(game.x * 10), Math.round(game.y * 10), game.collected, game.won ? 1 : 0]) {
    hash = Math.imul(hash ^ value, 16777619) >>> 0;
  }
  return hash >>> 0;
}
`;

const WEB_PAGE = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>Ember Run (web)</title>
<style>body{background:#14181d;color:#d8dde3;font:13px system-ui;margin:12px}canvas{border:1px solid #3a424c}</style></head>
<body><h3>Ember Run — web</h3><canvas id="c" width="640" height="384"></canvas>
<p>Arrows to run, Space to jump. Collect the three embers, reach the beacon. <span id="s"></span></p>
<script type="module">
import { createGame, step, digest } from "./core.mjs";
const game = createGame();
const keys = {};
addEventListener("keydown", (e) => { keys[e.code] = true; });
addEventListener("keyup", (e) => { keys[e.code] = false; });
const ctx = document.getElementById("c").getContext("2d");
function frame() {
  step(game, { right: !!keys.ArrowRight, left: !!keys.ArrowLeft, jump: !!keys.Space });
  ctx.fillStyle = "#87b7e8"; ctx.fillRect(0, 0, 640, 384);
  ctx.fillStyle = "#5a4632"; ctx.fillRect(0, 264, 640, 120);
  game.gems.forEach((x, i) => { if (!game.taken[i]) { ctx.fillStyle = "#ffdc3c"; ctx.fillRect(x * 2, 248, 14, 14); } });
  ctx.fillStyle = game.won ? "#ffffff" : "#5ae68c"; ctx.fillRect(560, 220, 18, 44);
  ctx.fillStyle = "#f0783c"; ctx.fillRect(game.x, game.y * 2 - 20, 20, 24);
  document.getElementById("s").textContent = "embers " + game.collected + "/3" + (game.won ? " — beacon reached!" : "") + " digest " + digest(game);
  requestAnimationFrame(frame);
}
frame();
</script></body></html>
`;

async function runConsolePort(dir: string, sourceName: string, sourceText: string, keysMask: number, frames: number, cacheDir: string, env: NodeJS.ProcessEnv): Promise<{ rom: string; receipt: Record<string, unknown> }> {
  await mkdir(dir, { recursive: true });
  const source = join(dir, sourceName);
  await writeFile(source, sourceText, "utf8");
  const built = await buildDebugRom({ source, outDir: join(dir, "build") });
  const harness = await ensureDebugHarness(cacheDir, env);
  const session = await EmulatorSession.open(harness, built.rom);
  try {
    await session.command("frames 30");
    const initialCapture = await captureScreenshot(session, join(dir, "build"));
    await writeFile(join(dir, "build", "initial-capture.png"), initialCapture.png);
    await session.command(`keys ${keysMask}`);
    const run = await session.command(`frames ${frames}`);
    await session.command("keys 0");
    const symbols = await loadSymbols(built.rom);
    const readVar = async (name: string): Promise<number | null> => {
      try {
        const bytes = await session.read(resolveAddress(name, symbols), 2);
        return built.platform === "gb" ? bytes[0]! : bytes[0]! | (bytes[1]! << 8);
      } catch {
        return null;
      }
    };
    const receipt: Record<string, unknown> = {
      platform: built.platform,
      frames: run.frame,
      cycles: run.cycles,
      symbols: built.symbols,
      buildLog: built.log,
      initialCapture: { path: "build/initial-capture.png", width: initialCapture.width, height: initialCapture.height, darkPixels: initialCapture.darkPixels, distinctColours: initialCapture.distinctColours },
    };
    if (built.platform === "gb") {
      receipt.collected = await readVar("wCollected");
      receipt.won = await readVar("wWon");
      receipt.playerX = await readVar("wPlayerX");
    } else {
      receipt.collected = await readVar("collected");
      receipt.won = await readVar("won");
      receipt.frameCounter = await readVar("frame_counter");
    }
    const capture = await captureScreenshot(session, join(dir, "build"));
    await writeFile(join(dir, "build", "capture.png"), capture.png);
    receipt.capture = { path: "build/capture.png", width: capture.width, height: capture.height, darkPixels: capture.darkPixels, distinctColours: capture.distinctColours };
    return { rom: built.rom, receipt };
  } finally {
    await session.close();
  }
}

/**
 * Realises one design on selected targets, building and running each version, and writes the
 * keeps/adapts matrix (matrix.json + matrix.md) into `dir`.
 */
export async function portGameDesign(dir: string, design: PortDesign, context: { cacheDir: string; env: NodeJS.ProcessEnv; targets?: readonly PortDesignTarget[] }): Promise<PortMatrix> {
  const selected = parsePortDesignTargets(context.targets);
  await mkdir(dir);
  const targets: PortTargetResult[] = [];

  if (selected.includes("macos-native")) {
    const macDir = join(dir, "macos");
    await scaffoldNativeEngine(macDir, {
      title: design.title,
      summary: design.summary,
      language: "swift",
      kind: "tile-platformer-2d",
      binary: "ember-run",
      targetFps: 60,
      features: ["AUDIO", "WALKERS", "PARALLAX", "GAMEPAD", "DOUBLE_JUMP"],
      tokens: {},
      rationale: "The full design: parallax backdrop, walkers, double jump, chip music and a gamepad, at 320x192 in Metal.",
    });
    const built = await buildNativeEngine(macDir);
    const initial = await runNativeEngineSelfTest(macDir, { frames: 1 });
    const input = "right:0-299;jump:40-44,120-124";
    const macRun = await runNativeEngineSelfTest(macDir, { frames: 300, input, capture: true });
    targets.push({
      target: "macos-native",
      engine: "Swift + Metal tile engine generated for this game",
      dir: macDir,
      keeps: ["run, jump and double-jump with coyote time", "all gems, the walker and the beacon goal", "parallax backdrop", "chip music and sound cues", "the OLVL level and its editor"],
      adapts: ["nothing: this is the reference version"],
      receipt: { frames: macRun.report.frames, input, initialGame: initial.report.game, game: macRun.report.game, capture: macRun.report.capture, render: macRun.report.render, perf: macRun.report.perf, buildLog: built.log },
    });
  }

  if (selected.includes("game-boy")) {
    const gb = await runConsolePort(join(dir, "gameboy"), "ember.asm", GB_ASM, 1 << 4, 600, context.cacheDir, context.env);
    targets.push({
      target: "game-boy",
      engine: "SM83 assembly written for this design (RGBDS, libmgba proof)",
      dir: join(dir, "gameboy"),
      keeps: ["run right and jump", "three embers to collect", "the beacon goal and win state"],
      adapts: ["five gems reduced to three for a one-screen course", "one life and no floor gaps", "160x144, four shades, one sprite palette", "no parallax, no walker, no double jump", "no music (the APU driver is the TS engine's; this port is silent)", "level is one screen wide instead of scrolling"],
      receipt: gb.receipt,
    });
  }

  if (selected.includes("game-boy-advance")) {
    const gba = await runConsolePort(join(dir, "gba"), "ember.c", GBA_C, 1 << 4, 1200, context.cacheDir, context.env);
    targets.push({
      target: "game-boy-advance",
      engine: "C (arm-none-eabi-gcc) mode-3 bitmap engine written for this design",
      dir: join(dir, "gba"),
      keeps: ["run right and jump", "three embers to collect", "the beacon goal and win state"],
      adapts: ["five gems reduced to three for a one-screen course", "240x160 bitmap rectangles instead of tiles and sprites", "no scrolling, no walker, no audio", "gravity simplified to a fixed arc"],
      receipt: gba.receipt,
    });
  }

  if (selected.includes("web")) {
    const webDir = join(dir, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(join(webDir, "core.mjs"), WEB_CORE, "utf8");
    await writeFile(join(webDir, "index.html"), WEB_PAGE, "utf8");
    const core = (await import(join(webDir, "core.mjs"))) as { createGame: () => unknown; step: (game: unknown, input: unknown) => unknown; digest: (game: unknown) => number };
    const webGame = core.createGame() as { collected: number; won: boolean; frame: number };
    for (let frame = 0; frame < 600; frame += 1) core.step(webGame, { right: true, left: false, jump: frame > 0 && frame % 200 === 0 });
    targets.push({
      target: "web",
      engine: "standalone canvas engine generated for this design (core.mjs simulation + page renderer)",
      dir: webDir,
      keeps: ["run right and jump", "three embers and the beacon", "fixed-step deterministic digest"],
      adapts: ["canvas rectangles instead of the atlas art", "keyboard only, no gamepad or audio", "one screen, no scrolling or parallax"],
      receipt: { frames: webGame.frame, collected: webGame.collected, won: webGame.won, digest: core.digest(webGame) },
    });
  }

  targets.sort((left, right) => selected.indexOf(left.target) - selected.indexOf(right.target));
  const matrix: PortMatrix = { design, createdAt: new Date().toISOString(), targets };
  await writeFile(join(dir, "matrix.json"), `${JSON.stringify(matrix, null, 2)}\n`, "utf8");
  await writeFile(join(dir, "matrix.md"), portMatrixMarkdown(matrix), "utf8");
  return matrix;
}

/** The persisted and returned side-by-side view of the same completed matrix. */
export function portMatrixMarkdown(matrix: PortMatrix): string {
  const { design, targets } = matrix;
  const lines = [
    `# ${design.title}: one design, ${targets.length} targets`,
    "",
    design.summary,
    "",
    "| Target | Engine | Keeps | Adapts |",
    "| --- | --- | --- | --- |",
    ...targets.map((target) => `| ${target.target} | ${target.engine} | ${target.keeps.join("; ")} | ${target.adapts.join("; ")} |`),
    "",
    "Each row was built and run when this matrix was written; receipts are in matrix.json.",
    "",
  ];
  return lines.join("\n");
}

