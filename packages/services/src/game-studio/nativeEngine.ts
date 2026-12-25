// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bespoke native engines, one per game (specs/game-engine-mode.md, "Game tools for the agent",
// rows 2844, 2846, 2877, 2881). From an engine design the emitter writes a new engine in Swift or
// C++ that talks to Metal directly, with no third-party engine and no shared runtime: the design
// decides the language, the module set, the level format and the tuning, so two designs produce
// two structurally different source trees. Builds use only the compilers on this Mac; a self-test
// renders real offscreen Metal frames and reports them — compile success alone proves nothing.
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { encodeRgbaPng } from "../game-engine/gameEngineAssets.js";
import { CPP_ENGINE_TEMPLATES } from "./cppTemplates.js";
import { SWIFT_ENGINE_TEMPLATES } from "./swiftTemplates.js";

const exec = promisify(execFile);

export type NativeEngineLanguage = "swift" | "cpp";
export type NativeEngineKind = "tile-platformer-2d" | "flight-3d";

/** The design an engine is generated from. Every field ends up in engine-design.md beside the sources. */
export interface NativeEngineDesign {
  title: string;
  /** What the player does, in one sentence; written into the game rules file. */
  summary: string;
  language: NativeEngineLanguage;
  kind: NativeEngineKind;
  /** Binary and folder-safe name, e.g. "ember-run". */
  binary: string;
  targetFps: number;
  /** Feature switches the templates read (Swift: AUDIO, WALKERS, PARALLAX, GAMEPAD, DOUBLE_JUMP). */
  features: string[];
  /** Template tokens beyond the defaults (physics speeds, sizes, tuning choices). */
  tokens: Record<string, string | number>;
  /** Why this shape fits this game, and what was considered instead. */
  rationale: string;
}

const SWIFT_DEFAULT_TOKENS: Record<string, string | number> = {
  STEP_HZ: 60, MIN_LEVEL_WIDTH: 20, MAX_LEVEL_WIDTH: 256, LEVEL_HEIGHT: 12, TILE_SIZE: 16,
  GRAVITY: "900.0", MAX_FALL: "420.0",
  REQUIRED_SPRITES: '"player_idle", "player_run1", "player_run2", "player_jump", "gem", "goal", "walker", "backdrop", "tile1", "tile2", "tile3", "tile4"',
  MUSIC_ON: "true", TUNE_NOTES: "262, 0, 330, 0, 392, 0, 330, 0", TUNE_NOTES_PER_SECOND: "6.0",
  MOVE_SPEED: "96.0", JUMP_SPEED: "300.0", LIVES: 3, PLAYER_WIDTH: 10, PLAYER_HEIGHT: 14,
  COYOTE_FRAMES: 5, WALKER_SPEED: "28.0", GOAL_CONDITION: "collected == gems.count",
  VIEW_WIDTH: 320, VIEW_HEIGHT: 192, SKY_RGB: "0.42, 0.70, 0.95", BACKDROP_LIFT: 16,
  TILE_DRAW: "perTile", PHYSICS_BROADPHASE: "allTiles", SPRITE_CAPACITY: 256,
  LANGUAGE_LINE: "Swift, Metal used directly",
  DEMO_INPUT: "right:0-900;jump:30-45,95-110,160-175,230-245,300-315,370-385,440-455",
  RENDER_SCALE: 4, ENGINE_KIND: "tile-sprite-2d", DEMO_FRAMES: 600,
};

const CPP_DEFAULT_TOKENS: Record<string, string | number> = {
  STEP_HZ: 60, VIEW_WIDTH: 640, VIEW_HEIGHT: 400,
  FIELD_LENGTH: "1200.0f", ASTEROIDS: 220, GATES: 8, GATE_RADIUS: "7.0f",
  SHIP_RADIUS: "1.1f", SHIP_SPEED: "55.0f", BOOST_FACTOR: "1.7f", STEER_ACCEL: "90.0f", HULL: 3,
  ROCK_SUBDIVISIONS: 3, FOG_DISTANCE: "230.0f",
  BROADPHASE: "BruteForce", DRAW_MODE: "PerObject", CULLING: "None", SPHERE_LOD: "Single",
  LANGUAGE_LINE: "C++, Metal used directly", ENGINE_KIND: "flight-3d",
  DEMO_INPUT: "right:20-50;up:70-95;left:120-160;boost:200-320", DEMO_FRAMES: 900,
};

/**
 * Resolves one template: `//#if NAME` / `//#else` / `//#endif` blocks against the feature set and
 * `{{TOKEN}}` values against the token map. A missing token or an unbalanced block is an error,
 * never a silently empty file.
 */
export function renderEngineTemplate(text: string, features: ReadonlySet<string>, tokens: Readonly<Record<string, string | number>>): string {
  const kept: string[] = [];
  const stack: boolean[] = [];
  for (const line of text.split("\n")) {
    const directive = /^\s*\/\/#(if|else|endif)\s*(\S*)/u.exec(line);
    if (directive) {
      if (directive[1] === "if") stack.push(features.has(directive[2]!));
      else if (directive[1] === "else") {
        if (stack.length === 0) throw new Error("A //#else has no //#if.");
        stack[stack.length - 1] = !stack[stack.length - 1];
      } else if (stack.pop() === undefined) throw new Error("A //#endif has no //#if.");
      continue;
    }
    if (stack.every(Boolean)) kept.push(line);
  }
  if (stack.length !== 0) throw new Error("A //#if has no //#endif.");
  return kept.join("\n").replace(/\{\{([A-Z0-9_]+)\}\}/gu, (_all, name: string) => {
    const value = tokens[name];
    if (value === undefined) throw new Error(`The design has no value for {{${name}}}.`);
    return String(value);
  });
}

export interface ScaffoldedEngine {
  dir: string;
  language: NativeEngineLanguage;
  binary: string;
  /** Source files written, relative to `dir`, sorted. */
  files: string[];
  designPath: string;
}

function designTokens(design: NativeEngineDesign): Record<string, string | number> {
  const defaults = design.language === "swift" ? SWIFT_DEFAULT_TOKENS : CPP_DEFAULT_TOKENS;
  return {
    ...defaults,
    ...design.tokens,
    TITLE: design.title,
    SUMMARY: design.summary,
    BINARY: design.binary,
    TARGET_FPS: design.targetFps,
  };
}

function designDocument(design: NativeEngineDesign): string {
  const format = design.language === "swift" ? "OLVL 1 (run-length tile map + entity records); atlas OATL" : "OFLD 1 (sphere bodies + ring gates); mesh pack OMSH";
  return `# Engine design: ${design.title}

${design.summary}

- Language: ${design.language === "swift" ? "Swift" : "C++"}, graphics: Metal used directly. No third-party engine.
- Kind: ${design.kind}. Target: macos-native at ${design.targetFps} frames per second.
- Modules: game loop, renderer, input, audio synth, physics, asset pipeline, profiler — written for this game alone.
- Level/mesh formats: ${format}. The editor generated for this game writes its own format.
- Features: ${design.features.join(", ") || "none optional"}.

## Why this shape

${design.rationale}

The profiler may rewrite only the tuning file; a change stays when the measured frame time improves.
`;
}

/** Writes the engine for `design` into `dir` (created): Sources/, assets, engine-design.md, build.sh. */
export async function scaffoldNativeEngine(dir: string, design: NativeEngineDesign): Promise<ScaffoldedEngine> {
  const kindMatches = design.language === "swift" ? design.kind === "tile-platformer-2d" : design.kind === "flight-3d";
  if (!kindMatches) throw new Error(`The ${design.language} engine is the ${design.language === "swift" ? "tile-platformer-2d" : "flight-3d"} kind; this design asks for ${design.kind}.`);
  const templates = design.language === "swift" ? SWIFT_ENGINE_TEMPLATES : CPP_ENGINE_TEMPLATES;
  const features = new Set(design.features);
  const tokens = designTokens(design);
  const sources = join(dir, "Sources");
  await mkdir(sources, { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  await mkdir(join(dir, ".orvlet", "game"), { recursive: true });
  const files: string[] = [];
  for (const [name, text] of Object.entries(templates)) {
    await writeFile(join(sources, name), renderEngineTemplate(text, features, tokens), "utf8");
    files.push(`Sources/${name}`);
  }
  if (design.language === "swift") files.push(...(await writeSwiftAssets(join(dir, "assets"))));
  const designPath = join(dir, ".orvlet", "game", "engine-design.md");
  await writeFile(designPath, designDocument(design), "utf8");
  await writeFile(join(dir, "engine-design.json"), `${JSON.stringify(design, null, 2)}\n`, "utf8");
  const build = design.language === "swift"
    ? `#!/bin/bash\nset -e\ncd "$(dirname "$0")"\nmkdir -p build\nxcrun swiftc -O -target arm64-apple-macos14.0 Sources/*.swift -o build/${design.binary}\n./build/${design.binary} --pack-assets assets/src assets/game.atlas >/dev/null\n`
    : `#!/bin/bash\nset -e\ncd "$(dirname "$0")"\nmkdir -p build\nxcrun clang++ -O2 -std=c++17 -target arm64-apple-macos14.0 Sources/*.cpp Sources/*.mm -o build/${design.binary} -framework Metal -framework QuartzCore -framework AppKit -framework Foundation\n./build/${design.binary} --bake-meshes assets/game.meshes\n./build/${design.binary} --make-field assets/field-1.fld\n`;
  await writeFile(join(dir, "build.sh"), build, { encoding: "utf8", mode: 0o755 });
  files.push("build.sh", "engine-design.json");
  return { dir, language: design.language, binary: design.binary, files: files.sort(), designPath };
}

async function toolRun(command: string, args: string[], cwd: string, timeoutMs = 600_000): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(command, args, { cwd, timeout: timeoutMs });
    return { stdout, stderr };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: string | number; message: string };
    if (failure.code === "ENOENT") throw new Error(`${command} is not installed on this Mac.`);
    throw new Error(`${basename(command)} failed:\n${`${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim().slice(-3000) || failure.message}`);
  }
}

export interface NativeEngineBuild {
  binaryPath: string;
  log: string;
}

/** Compiles a scaffolded engine and runs its asset pipeline (atlas pack, or mesh bake + field). */
export async function buildNativeEngine(dir: string): Promise<NativeEngineBuild> {
  const design = JSON.parse(await readFile(join(dir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const { stdout, stderr } = await toolRun("/bin/bash", ["build.sh"], dir);
  const binaryPath = join(dir, "build", design.binary);
  if (!(await stat(binaryPath).then((info) => info.isFile(), () => false))) throw new Error("The build script ran but produced no binary.");
  return { binaryPath, log: `${stdout}${stderr}`.trim().slice(-1500) };
}

export interface NativeEngineReport {
  /** The engine binary's own JSON report. */
  report: Record<string, unknown>;
  log: string;
}

/**
 * Runs the engine's headless (or windowed) self-test: real offscreen Metal frames, the game's own
 * frame, render and performance numbers. The report is the binary's, parsed, never re-derived here.
 */
export async function runNativeEngineSelfTest(dir: string, options: { frames?: number; input?: string; level?: string; capture?: boolean; window?: boolean } = {}): Promise<NativeEngineReport> {
  const design = JSON.parse(await readFile(join(dir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const binary = join(dir, "build", design.binary);
  const args = ["--frames", String(options.frames ?? 600), "--assets", join(dir, "assets"), "--report", join(dir, "build", "report.json")];
  if (options.input) args.push("--input", options.input);
  if (options.level) args.push(design.language === "swift" ? "--level" : "--field", options.level);
  if (options.capture && !options.window) args.push("--capture", join(dir, "build", "capture.ppm"));
  if (options.window) args.push("--window");
  const { stdout, stderr } = await toolRun(binary, args, dir, 300_000);
  const line = stdout.trim().split("\n").reverse().find((entry) => entry.startsWith("{"));
  if (!line) throw new Error(`The engine printed no report. ${stderr.trim()}`.trim());
  const report = JSON.parse(line) as Record<string, unknown>;
  if (report.ok !== true) throw new Error(`The engine self-test failed: ${String(report.error ?? line)}`);
  return { report, log: stderr.trim().slice(-800) };
}

/** The engine's own level/field validation, the way the game loads it (`--check-level` / `--check-field`). */
export async function checkNativeLevel(dir: string, levelPath: string): Promise<Record<string, unknown>> {
  const design = JSON.parse(await readFile(join(dir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const binary = join(dir, "build", design.binary);
  const { stdout } = await toolRun(binary, [design.language === "swift" ? "--check-level" : "--check-field", levelPath], dir, 60_000);
  const line = stdout.trim().split("\n").reverse().find((entry) => entry.startsWith("{"));
  if (!line) throw new Error("The engine printed no level check.");
  return JSON.parse(line) as Record<string, unknown>;
}

/** Lists a scaffolded engine's source files with sizes, for structural comparison of two engines. */
export async function describeNativeEngine(dir: string): Promise<{ design: NativeEngineDesign; files: { path: string; bytes: number }[] }> {
  const design = JSON.parse(await readFile(join(dir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const names = (await readdir(join(dir, "Sources"))).sort();
  const files = [];
  for (const name of names) files.push({ path: `Sources/${name}`, bytes: (await stat(join(dir, "Sources", name))).size });
  return { design, files };
}

/** The directory a scaffolded engine lives in, from its design path (for tool results). */
export const engineDesignDir = (designPath: string): string => dirname(dirname(dirname(designPath)));

// ---------------------------------------------------------------------------------------------------------------
// The Swift engine's starter assets: original shapes drawn locally, plus the first OLVL level.
// Row 2874 replaces the shapes with local-model art in the same sizes; the level is the editor's.
// ---------------------------------------------------------------------------------------------------------------

type Rgba = readonly [number, number, number, number];
const CLEAR: Rgba = [0, 0, 0, 0];

function spritePng(width: number, height: number, pixel: (x: number, y: number) => Rgba): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4);
  return encodeRgbaPng({ width, height, data });
}

function blob(colour: Rgba, width = 14, height = 16): Buffer {
  return spritePng(width, height, (x, y) => {
    const cx = (x - width / 2 + 0.5) / (width / 2);
    const cy = (y - height / 2 + 0.5) / (height / 2);
    const d = cx * cx + cy * cy;
    if (d > 1) return CLEAR;
    return d > 0.7 ? [30, 20, 40, 255] : colour;
  });
}

export interface SwiftLevelData {
  width: number;
  height: number;
  tileSize: number;
  spawnX: number;
  spawnY: number;
  /** Row-major tile ids (0 empty, 1 ground, 2 brick, 3 ledge, 4 spike). */
  tiles: number[];
  entities: { kind: number; parameter: number; x: number; y: number }[];
}

/** Encodes an OLVL 1 level exactly as the generated Swift engine decodes it. */
export function encodeOlvl(level: SwiftLevelData): Buffer {
  const header = Buffer.alloc(4 + 14);
  header.write("OLVL", 0, "ascii");
  const fields = [1, level.width, level.height, level.tileSize, level.spawnX, level.spawnY, level.entities.length];
  fields.forEach((value, index) => header.writeUInt16LE(value, 4 + index * 2));
  const runs: number[] = [];
  for (let i = 0; i < level.tiles.length;) {
    let j = i;
    while (j < level.tiles.length && level.tiles[j] === level.tiles[i] && j - i < 255) j += 1;
    runs.push(j - i, level.tiles[i]!);
    i = j;
  }
  const entities = Buffer.alloc(level.entities.length * 6);
  level.entities.forEach((entity, index) => {
    entities[index * 6] = entity.kind;
    entities[index * 6 + 1] = entity.parameter;
    entities.writeUInt16LE(entity.x, index * 6 + 2);
    entities.writeUInt16LE(entity.y, index * 6 + 4);
  });
  return Buffer.concat([header, Buffer.from(runs), entities]);
}

/** Decodes an OLVL 1 level (the editor's read path); throws on anything the engine would refuse. */
export function decodeOlvl(bytes: Buffer): SwiftLevelData {
  if (bytes.length < 18 || bytes.subarray(0, 4).toString("ascii") !== "OLVL") throw new Error("Not an OLVL level file.");
  const u16 = (at: number) => bytes.readUInt16LE(at);
  if (u16(4) !== 1) throw new Error(`Level version ${u16(4)} is not supported (this engine reads version 1).`);
  const [width, height, tileSize, spawnX, spawnY, entityCount] = [u16(6), u16(8), u16(10), u16(12), u16(14), u16(16)];
  const tiles: number[] = [];
  let at = 18;
  while (tiles.length < width! * height!) {
    if (at + 1 >= bytes.length) throw new Error("The level file ends early.");
    const count = bytes[at]!;
    const tile = bytes[at + 1]!;
    at += 2;
    if (count === 0 || tile > 4) throw new Error(`The level has a bad tile run (count ${count}, tile ${tile}).`);
    for (let i = 0; i < count; i += 1) tiles.push(tile);
  }
  if (tiles.length !== width! * height!) throw new Error("The tile runs do not add up.");
  const entities: SwiftLevelData["entities"] = [];
  for (let i = 0; i < entityCount!; i += 1) {
    if (at + 5 >= bytes.length) throw new Error("The level file ends early.");
    entities.push({ kind: bytes[at]!, parameter: bytes[at + 1]!, x: u16(at + 2), y: u16(at + 4) });
    at += 6;
  }
  if (at !== bytes.length) throw new Error("The level file has stray bytes at the end.");
  return { width: width!, height: height!, tileSize: tileSize!, spawnX: spawnX!, spawnY: spawnY!, tiles, entities };
}

/** The starter level: ground with two gaps, three ledges, one spike bed, five gems, one walker, one goal. */
export function starterSwiftLevel(edited = false): SwiftLevelData {
  const width = 80;
  const height = 12;
  const tiles = Array.from({ length: width * height }, () => 0);
  const set = (x: number, y: number, tile: number) => { tiles[y * width + x] = tile; };
  for (let x = 0; x < width; x += 1) {
    if ([22, 23, 24, 45, 46].includes(x)) continue;
    set(x, 10, 1);
    set(x, 11, 1);
  }
  for (let x = 12; x < 16; x += 1) set(x, 7, 2);
  for (let x = 30; x < 34; x += 1) set(x, 6, 2);
  set(38, 9, 4);
  set(39, 9, 4);
  for (let x = 52; x < 58; x += 1) set(x, 7, 2);
  const entities: SwiftLevelData["entities"] = [
    { kind: 1, parameter: 0, x: 13 * 16, y: 6 * 16 },
    { kind: 1, parameter: 0, x: 31 * 16, y: 5 * 16 },
    { kind: 1, parameter: 0, x: 18 * 16, y: 9 * 16 },
    { kind: 1, parameter: 0, x: 54 * 16, y: 6 * 16 },
    { kind: 1, parameter: 0, x: 66 * 16, y: 9 * 16 },
    { kind: 3, parameter: 0, x: 60 * 16, y: 9 * 16 + 4 },
    { kind: 2, parameter: 0, x: 76 * 16, y: 9 * 16 },
  ];
  if (edited) {
    for (let x = 4; x < 8; x += 1) set(x, 8, 2);
    entities.push({ kind: 1, parameter: 0, x: 5 * 16, y: 7 * 16 });
  }
  return { width, height, tileSize: 16, spawnX: 2 * 16, spawnY: 8 * 16, tiles, entities };
}

async function writeSwiftAssets(assetsDir: string): Promise<string[]> {
  const src = join(assetsDir, "src");
  await mkdir(src, { recursive: true });
  const sprites: Record<string, Buffer> = {
    "player_idle.png": blob([240, 120, 60, 255]),
    "player_run1.png": blob([250, 140, 60, 255]),
    "player_run2.png": blob([230, 100, 60, 255]),
    "player_jump.png": blob([255, 170, 80, 255]),
    "gem.png": spritePng(16, 16, (x, y) => (Math.abs(x - 7.5) + Math.abs(y - 7.5) < 6 ? [255, 220, 60, 255] : CLEAR)),
    "goal.png": spritePng(16, 16, (x, y) => (x === 2 || x === 3 || (x >= 4 && x < 13 && y >= 1 && y < 8) ? [90, 230, 140, 255] : CLEAR)),
    "walker.png": blob([150, 60, 200, 255], 16, 16),
    "backdrop.png": spritePng(64, 48, (x, y) => (y > 24 - Math.abs((x % 32) - 16) ? [70, 110, 150, 255] : CLEAR)),
    "tile1.png": spritePng(16, 16, (_x, y) => (y < 4 ? [90, 180, 80, 255] : [120, 84, 50, 255])),
    "tile2.png": spritePng(16, 16, (x, y) => (y % 8 === 0 || (x + Math.floor(y / 8) * 4) % 8 === 0 ? [60, 40, 30, 255] : [170, 90, 60, 255])),
    "tile3.png": spritePng(16, 16, (_x, y) => (y < 5 ? [200, 170, 110, 255] : CLEAR)),
    "tile4.png": spritePng(16, 16, (x, y) => (y >= 15 - 2 * Math.min(x % 8, 7 - (x % 8)) - 1 ? [220, 220, 230, 255] : CLEAR)),
  };
  const written: string[] = [];
  for (const [name, png] of Object.entries(sprites)) {
    await writeFile(join(src, name), png);
    written.push(`assets/src/${name}`);
  }
  await writeFile(join(assetsDir, "level-1.lvl"), encodeOlvl(starterSwiftLevel()));
  written.push("assets/level-1.lvl");
  return written;
}

