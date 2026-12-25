// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The generated project's non-code files (specs/game-engine-mode.md): the page, the scene manifest
 * the constraint checker reads, the example mod, the engine design document the user approves, and
 * the README that keeps the project usable with ordinary tools.
 */

export const GAME_INDEX_HTML_TEMPLATE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' file:; script-src 'self' file: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' file:">
<title>Star Runner</title>
<style>
  html, body { margin: 0; height: 100%; background: #05070c; overflow: hidden; font-family: ui-monospace, Menlo, monospace; }
  #stage { position: relative; width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center; }
  #screen { position: relative; width: min(100vw, calc(100vh * 16 / 9)); aspect-ratio: 16 / 9; background: #05070c; overflow: hidden; }
  canvas { width: 100%; height: 100%; display: block; image-rendering: pixelated; }
  #hud { position: absolute; inset: 0; pointer-events: none; color: var(--hud-color, #f4d35e); text-shadow: 0 1px 0 #000; }
  #title { position: absolute; top: 2.2%; left: 2.5%; font-size: clamp(10px, 1.6vmin, 20px); letter-spacing: 0.12em; }
  #score { position: absolute; top: 2.2%; right: 2.5%; font-size: clamp(10px, 1.6vmin, 20px); }
  #frame { position: absolute; bottom: 2%; left: 2.5%; font-size: clamp(8px, 1.2vmin, 14px); opacity: 0.65; }
  #note { position: absolute; bottom: 8%; width: 100%; text-align: center; font-size: clamp(9px, 1.5vmin, 18px); color: #ffffff; }
  #captions { display: none; position: absolute; bottom: 13%; width: 100%; text-align: center; font-size: clamp(10px, 1.6vmin, 20px); color: #ffffff; background: rgba(0,0,0,0.55); padding: 0.15em 0; }
  #scanlines { display: none; position: absolute; inset: 0; pointer-events: none;
    background: repeating-linear-gradient(to bottom, rgba(0,0,0,0.32) 0px, rgba(0,0,0,0.32) 1px, transparent 1px, transparent 3px);
    box-shadow: inset 0 0 18vmin rgba(0,0,0,0.65); }
  body.crt canvas { filter: saturate(1.25) contrast(1.1) brightness(1.05); }
  body.crt #scanlines { display: block; }
  body.crt #screen { border-radius: 2.5% / 4%; transform: perspective(1200px) rotateX(0.6deg) scale(0.995); }
</style>
</head>
<body>
<div id="stage"><div id="screen">
  <canvas id="game" width="320" height="180"></canvas>
  <div id="scanlines"></div>
  <div id="hud"><div id="title">STAR RUNNER</div><div id="score">SCORE 0 / 5</div><div id="frame">FRAME 0</div><div id="note"></div><div id="captions"></div></div>
</div></div>
<script src="./atlas.js"></script>
<script src="./game.js"></script>
</body>
</html>
`;

/** The scene manifest: real level art, and the exact input of the hardware constraint checker. */
export const GAME_SCENE_TEMPLATE = `${JSON.stringify(
  {
    version: 1,
    frames: [
      {
        id: "idle",
        sprites: [
          { id: "sky-1", asset: "assets/sky.png", x: 12, y: 22, w: 26, h: 10, palette: "sky" },
          { id: "sky-2", asset: "assets/sky.png", x: 96, y: 18, w: 18, h: 8, palette: "sky" },
          { id: "sky-3", asset: "assets/sky.png", x: 212, y: 30, w: 22, h: 9, palette: "sky" },
          { id: "ridge-left", asset: "assets/ridge.png", x: 0, y: 112, w: 84, h: 44, palette: "sky" },
          { id: "ridge-right", asset: "assets/ridge.png", x: 236, y: 120, w: 84, h: 36, palette: "sky" },
          { id: "sign", asset: "assets/sign.png", x: 270, y: 132, w: 14, h: 24, palette: "sky" },
        ],
      },
    ],
    palettes: [
      { id: "sky", colors: ["#0b1020", "#3b4a6b", "#f4d35e", "#f7f7f7"] },
    ],
    tiles: [
      { asset: "assets/sky.png", tiles: 16, bytesPerTile: 16 },
      { asset: "assets/ridge.png", tiles: 24, bytesPerTile: 16 },
      { asset: "assets/sign.png", tiles: 4, bytesPerTile: 16 },
    ],
    rom: { mapper: "none", bytes: 22528 },
  },
  null,
  2,
)}\n`;

/** The example mod: presentation only, so replays stay valid whatever mods are enabled. */
export const GAME_EXAMPLE_MOD_TEMPLATE = String.raw`// Example mod for this game's own engine (specs/game-engine-mode.md, row 2887).
// Mods receive a small API: setPresentation, on, getState, toast. Presentation hooks never touch
// the simulation, so input replays and save bytes stay deterministic with or without the mod.
export const id = "example-boost";

export default function register(api) {
  api.setPresentation({ title: "STAR RUNNER - AMBER", hudColor: "#ffb347", note: "Example mod loaded" });
  api.on("collect", (payload) => api.toast("Nice! " + payload.score + " gems"));
  api.on("clear", (payload) => api.toast("Clear at " + payload.score + " gems"));
  api.on("frame", (state) => {
    if (state.score > 0) api.setPresentation({ title: "STAR RUNNER - AMBER " + state.score });
  });
}
`;

/**
 * The generated level and tilemap editor (row 2877). It is served by the Local Host from the
 * project's own `editor/` folder, reads and writes the engine's `assets/levels/level-1.json` format,
 * and shows the target's real tile size and palette.
 */
export const GAME_EDITOR_HTML_TEMPLATE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Level editor</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #10131a; color: #e8eef7; font: 13px ui-monospace, Menlo, monospace; }
  header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #2a3240; flex-wrap: wrap; }
  h1 { font-size: 14px; margin: 0 12px 0 0; letter-spacing: 0.08em; }
  button { background: #1c2430; color: #e8eef7; border: 1px solid #34404f; border-radius: 4px; padding: 4px 8px; font: inherit; cursor: pointer; }
  button.active { border-color: #f4d35e; color: #f4d35e; }
  canvas { display: block; margin: 12px; image-rendering: pixelated; background: #05070c; border: 1px solid #34404f; cursor: crosshair; }
  #status { padding: 0 12px 12px; color: #9fb0c4; }
  .swatch { display: inline-block; width: 12px; height: 12px; margin-right: 4px; vertical-align: -2px; border: 1px solid #000; }
</style>
</head>
<body>
<header>
  <h1>LEVEL EDITOR</h1>
  <span id="tools"></span>
  <button data-testid="editor-save" id="save">Save level</button>
  <button data-testid="editor-reload" id="reload">Reload</button>
  <span id="palette"></span>
</header>
<canvas id="grid" width="640" height="360" data-testid="editor-canvas"></canvas>
<div id="status" data-testid="editor-status">Loading level...</div>
<script src="./editor.js"></script>
</body>
</html>
`;

export const GAME_EDITOR_JS_TEMPLATE = String.raw`// Generated level and tilemap editor (row 2877). It edits the engine's own level file through the
// Local Host's editor endpoint; the saved level is what the next build bundles into the game.
const TOOLS = [
  { id: "select", label: "Select" },
  { id: "empty", label: "Erase", tile: 0 },
  { id: "ground", label: "Ground", tile: 1 },
  { id: "brick", label: "Brick", tile: 2 },
  { id: "spike", label: "Spike", tile: 3 },
  { id: "goal", label: "Goal", tile: 4 },
];
const prefix = location.pathname.replace(/\/index\.html$/u, "").replace(/\/$/u, "");
let level = null;
let manifest = null;
let tool = "ground";
let dragging = false;
const canvas = document.getElementById("grid");
const context = canvas.getContext("2d");
const statusNode = document.getElementById("status");
const toolsNode = document.getElementById("tools");
const paletteNode = document.getElementById("palette");

function api(path) { return prefix + "/api/" + path; }

async function readJson(path) {
  const response = await fetch(api(path), { cache: "no-store" });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

function palette() {
  return manifest && Array.isArray(manifest.palette) && manifest.palette.length ? manifest.palette : ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"];
}

function draw() {
  if (!level) return;
  const tile = level.tileSize;
  const scale = Math.max(1, Math.floor(Math.min(canvas.width / (level.width * tile), canvas.height / (level.height * tile))));
  canvas.width = level.width * tile * scale;
  canvas.height = level.height * tile * scale;
  const colors = palette();
  context.fillStyle = colors[0];
  context.fillRect(0, 0, canvas.width, canvas.height);
  for (let y = 0; y < level.height; y += 1) {
    for (let x = 0; x < level.width; x += 1) {
      const kind = level.tiles[y * level.width + x] || 0;
      if (kind === 0) continue;
      context.fillStyle = colors[Math.min(colors.length - 1, kind)];
      context.fillRect(x * tile * scale, y * tile * scale, tile * scale, tile * scale);
      context.strokeStyle = "rgba(0,0,0,0.25)";
      context.strokeRect(x * tile * scale, y * tile * scale, tile * scale, tile * scale);
    }
  }
  for (const gem of level.gems) {
    context.fillStyle = colors[Math.min(colors.length - 1, 2)];
    context.beginPath();
    context.arc(gem.x * scale + (tile * scale) / 2, gem.y * scale + (tile * scale) / 2, (tile * scale) / 3, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = "#ffffff";
  context.fillRect(level.spawn.x * scale, level.spawn.y * scale, tile * scale, tile * 2 * scale);
  context.strokeStyle = "#f4d35e";
  context.lineWidth = 2;
  context.strokeRect(level.goal.x * scale, level.goal.y * scale, tile * scale, tile * 2 * scale);
}

function paint(event) {
  if (!level || !["empty", "ground", "brick", "spike", "goal"].includes(tool)) return;
  const rect = canvas.getBoundingClientRect();
  const tile = level.tileSize;
  const scale = canvas.width / (level.width * tile);
  const x = Math.floor(((event.clientX - rect.left) / rect.width) * level.width);
  const y = Math.floor(((event.clientY - rect.top) / rect.height) * level.height);
  if (x < 0 || y < 0 || x >= level.width || y >= level.height) return;
  const chosen = TOOLS.find((entry) => entry.id === tool);
  if (!chosen) return;
  level.tiles[y * level.width + x] = chosen.tile;
  draw();
  statusNode.textContent = "Edited " + x + "," + y + " (" + tool + "). Not saved yet.";
}

async function save() {
  statusNode.textContent = "Saving...";
  try {
    const response = await fetch(api("level"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level }) });
    if (!response.ok) throw new Error(await response.text());
    const result = await response.json();
    statusNode.textContent = "Saved " + level.name + " (" + level.width + "x" + level.height + ", digest " + result.digest + "). The next build loads it.";
  } catch (error) {
    statusNode.textContent = "Save failed: " + (error instanceof Error ? error.message : String(error));
  }
}

for (const entry of TOOLS) {
  const button = document.createElement("button");
  button.textContent = entry.label;
  button.dataset.testid = "editor-tool-" + entry.id;
  button.className = entry.id === tool ? "active" : "";
  button.onclick = () => {
    tool = entry.id;
    for (const child of toolsNode.children) child.className = child === button ? "active" : "";
  };
  toolsNode.append(button);
}

canvas.addEventListener("pointerdown", (event) => { dragging = true; paint(event); });
canvas.addEventListener("pointermove", (event) => { if (dragging) paint(event); });
window.addEventListener("pointerup", () => { dragging = false; });
document.getElementById("save").onclick = () => void save();
document.getElementById("reload").onclick = () => void boot();

async function boot() {
  try {
    const [loadedLevel, loadedManifest] = await Promise.all([readJson("level"), readJson("assets")]);
    level = loadedLevel.level;
    manifest = loadedManifest.manifest;
    for (const color of palette()) {
      const swatch = document.createElement("span");
      swatch.className = "swatch";
      swatch.style.background = color;
      paletteNode.append(swatch);
    }
    draw();
    statusNode.textContent = level.name + ": " + level.width + "x" + level.height + ", tile " + level.tileSize + "px. Pick a tool and paint.";
  } catch (error) {
    statusNode.textContent = "Could not load the level: " + (error instanceof Error ? error.message : String(error));
  }
}

void boot();
`;

export const GAME_PROJECT_TSCONFIG_TEMPLATE = `${JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
      lib: ["ES2022", "DOM"],
    },
    include: ["src"],
  },
  null,
  2,
)}\n`;

export function gameEngineDesignDocument(params: {
  name: string;
  targetLabel: string;
  graphics: string;
  input: string;
  packaging: string;
  frameBudgetMs: number;
  memoryBudgetMb: number;
  language: "TypeScript (hand-written, local type stripper)" | "Swift" | "C++" | "Rust";
  createdBy: string;
}): string {
  return `# Engine design: ${params.name}

Status: approved by the user when the game project was created. This document is the versioned engine
design required by \`specs/game-engine-mode.md\`. The engine is bespoke to this game: it is a small
fixed-step 2D engine, not a general-purpose engine, and it is generated for the target below.

## Shape

- **Language**: ${params.language}.
- **Target**: ${params.targetLabel}.
- **Graphics API**: ${params.graphics}.
- **Input**: ${params.input}.
- **Packaging**: ${params.packaging}.
- **Frame budget**: ${params.frameBudgetMs} ms per frame (fixed ${60} Hz simulation).
- **Memory budget**: ${params.memoryBudgetMb} MB.
- **Created**: ${params.createdBy}.

## Module boundaries

| Module | Owns | Never does |
| --- | --- | --- |
| \`src/core.ts\` | Fixed-step simulation, frame digest, 32-byte save record | DOM, timers, files, network |
| \`src/renderer-webgpu.ts\` | WebGPU draw of the sprite list | Simulation or input |
| \`src/renderer-webgl2.ts\` | WebGL2 fallback draw of the same sprite list | Simulation or input |
| \`src/main.ts\` | Animation-frame accumulator, input, WebAudio, save media, mods, recording | Game rules |
| \`assets/scene.json\` | Level art and the hardware-constraint manifest | Runtime state |
| \`mods/\` | Presentation-only mods against the engine's API | Simulation, saves or network |

## Ownership

The engine source, the game's assets, the level files and this design document are the user's own
files in this project folder. Orvlet keeps no copy outside the folder and claims no rights in them.
They stay ordinary TypeScript, JSON and PNG files that work with any editor, and the game exports as
a standalone macOS app without Orvlet.

## Why this shape

A platformer needs a deterministic simulation that can be replayed and saved, and it needs a
renderer that can fall back when WebGPU is unavailable. Splitting the pure core from the runtime is
what makes a replay a regression test: the same \`step\` and \`digest\` run in the browser and in the
Host's headless runner. A generative or scene-graph engine would add surface this game never uses.

## Alternatives considered

- A third-party engine: rejected; the owner asked for a from-scratch engine for each game.
- A single monolithic file: rejected; the core must run without a DOM for replay tests.
- WebGL2 only: rejected; the web target asks for WebGPU with a WebGL2 fallback.
- Rust/C++ to WebAssembly: no \`wasm32\` toolchain is installed on this Mac, so the hand-written
  TypeScript route is used; the design can move to wasm when the owner approves the install plan.

## Changes

Edit the source in \`src/\` and the user's changes are kept. A design change is a new edit to this
document; the Host records its hash with every build.
`;
}

export const GAME_PROJECT_README_TEMPLATE = String.raw`# Star Runner

A small game with an engine generated for it by Orvlet (game engine mode). The source is ordinary
TypeScript and the project stays usable without Orvlet.

## Play

Open \"dist/index.html\" after a build, or use Play in Orvlet. Arrow keys or A/D move, Space jumps.

## Build

The Orvlet Host builds with the local TypeScript toolchain:

- \"dist/game.js\" - the browser bundle (classic script, so the export plays from \"file://\")
- \"dist/core.mjs\" - the pure core used by the headless replay runner

## Replays

Every play run records its inputs and one digest per frame. \"Run replays\" re-executes them through
the same fixed-step core and fails at the first frame whose state or output differs.

## Saves

The save record is 32 bytes and is padded to the target's save media (cartridge SRAM, memory card,
disc or file). Saves survive a power-off and reload; a bad checksum is refused.

## Mods

Mods are modules under \"mods/\" that receive \"setPresentation\", \"on(event, handler)\", \"getState\"
and \"toast\". \"mods/example-boost.mod.js\" is enabled with the Mods toggle. Mods are presentation-only
by design, so enabling one never changes replay digests or save bytes.
`;
