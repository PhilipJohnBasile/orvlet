// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The generated game's portable core (specs/game-engine-mode.md). It is written into the user's
 * project as `src/core.ts`; it owns the fixed-step simulation, the frame digest and the save bytes,
 * and it has no DOM or process access so the same file runs headlessly for replay regression tests.
 *
 * The level, the generated art manifest and the scene are real project files the user can edit
 * (rows 2874 and 2877), so the level editor's saves and a regenerated atlas change the game.
 */
export const GAME_CORE_TEMPLATE = String.raw`// Orvlet game engine core (generated for this game, rows 2845/2874/2877/2879).
// Pure simulation: no DOM, no timers. The browser runtime and the replay runner both call step().
import scene from "../assets/scene.json";
import levelData from "../assets/levels/level-1.json";
import assets from "../assets/assets.json";

export const FIXED_STEP_HZ = 60;
export const WORLD = {
  width: 320,
  height: 180,
  ground: 156,
  gravity: 980,
  runSpeed: 132,
  jumpSpeed: 348,
  goalX: 296,
};

export interface InputState { left: boolean; right: boolean; jump: boolean; start: boolean }
export interface ScenePalette { id: string; colors: string[] }
export interface SceneSprite { id: string; asset: string; x: number; y: number; w: number; h: number; palette: string }
export interface SceneFrame { id: string; sprites: SceneSprite[] }
export interface GameScene { version: number; frames: SceneFrame[]; palettes: ScenePalette[]; tiles: { asset: string; tiles: number; bytesPerTile: number }[]; rom: { mapper: string; bytes: number } }
export interface AtlasEntry { id: string; x: number; y: number; w: number; h: number }
export interface AssetManifest { version: number; source: string; tileSize: number; palette: string[]; atlas: { asset: string; width: number; height: number; entries: AtlasEntry[] } }
export interface Level { version: number; name: string; width: number; height: number; tileSize: number; tiles: number[]; spawn: { x: number; y: number }; gems: { id: string; x: number; y: number }[]; goal: { x: number; y: number } }
export interface Sprite { id: string; x: number; y: number; w: number; h: number; color: string; asset: string }
export interface Gem { id: string; x: number; y: number; taken: boolean }
export interface State {
  frame: number;
  seed: number;
  rng: number;
  playerX: number;
  playerY: number;
  vx: number;
  vy: number;
  onGround: boolean;
  score: number;
  taken: number;
  deaths: number;
  over: boolean;
  clearedFrame: number;
  message: string;
  levelDigest: number;
  gems: Gem[];
  p2X: number;
  p2Y: number;
  p2vx: number;
  p2vy: number;
  p2OnGround: boolean;
  p2Score: number;
}

export const SCENE = scene as GameScene;
export const ASSETS = assets as AssetManifest;
export const LEVEL = levelData as Level;
const TILE = LEVEL.tileSize;
WORLD.width = LEVEL.width * TILE;
WORLD.height = LEVEL.height * TILE;
const GROUND_ROW = Math.floor((156 - TILE) / TILE) + 1;
WORLD.ground = GROUND_ROW * TILE;
WORLD.goalX = LEVEL.goal.x;

const BASE_PALETTE = SCENE.palettes[0] ? SCENE.palettes[0].colors : ASSETS.palette;
const colorAt = (index: number) => BASE_PALETTE[index % BASE_PALETTE.length] || BASE_PALETTE[0] || "#ffffff";
const entry = (id: string): AtlasEntry => ASSETS.atlas.entries.find((item) => item.id === id) || { id, x: 0, y: 0, w: TILE, h: TILE };

function levelDigestValue(): number {
  let hash = 0x811c9dc5;
  const text = LEVEL.name + "|" + LEVEL.width + "x" + LEVEL.height + "|" + LEVEL.tiles.join(",") + "|" + LEVEL.gems.map((gem) => gem.x + "," + gem.y).join(";") + "|" + LEVEL.goal.x + "," + LEVEL.goal.y;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash >>> 0;
}

export const LEVEL_DIGEST = levelDigestValue();

function nextRng(value: number): number {
  let t = (value + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

export function createState(seed: number): State {
  let rng = (seed ^ 0x9e3779b9) >>> 0;
  rng = nextRng(rng);
  return {
    frame: 0,
    seed,
    rng,
    playerX: LEVEL.spawn.x,
    playerY: LEVEL.spawn.y,
    vx: 0,
    vy: 0,
    onGround: false,
    score: 0,
    taken: 0,
    deaths: 0,
    over: false,
    clearedFrame: 0,
    message: "",
    levelDigest: LEVEL_DIGEST,
    gems: LEVEL.gems.map((gem) => ({ id: gem.id, x: gem.x, y: gem.y, taken: false })),
    p2X: LEVEL.spawn.x + TILE * 2,
    p2Y: LEVEL.spawn.y,
    p2vx: 0,
    p2vy: 0,
    p2OnGround: false,
    p2Score: 0,
  };
}

function tileAt(x: number, y: number): number {
  const column = Math.floor(x / TILE);
  const row = Math.floor(y / TILE);
  if (column < 0 || row < 0 || column >= LEVEL.width || row >= LEVEL.height) return 0;
  return LEVEL.tiles[row * LEVEL.width + column] || 0;
}

function solid(kind: number): boolean {
  return kind === 1 || kind === 2;
}

function boxHitsSolid(x: number, y: number, w: number, h: number): boolean {
  const left = Math.floor(x / TILE);
  const right = Math.floor((x + w - 1) / TILE);
  const top = Math.floor(y / TILE);
  const bottom = Math.floor((y + h - 1) / TILE);
  for (let row = top; row <= bottom; row += 1) {
    for (let column = left; column <= right; column += 1) {
      if (column < 0 || row < 0 || column >= LEVEL.width || row >= LEVEL.height) continue;
      if (solid(LEVEL.tiles[row * LEVEL.width + column] || 0)) return true;
    }
  }
  return false;
}

function onSpike(x: number, y: number, w: number, h: number): boolean {
  const left = Math.floor(x / TILE);
  const right = Math.floor((x + w - 1) / TILE);
  const top = Math.floor(y / TILE);
  const bottom = Math.floor((y + h - 1) / TILE);
  for (let row = top; row <= bottom; row += 1) {
    for (let column = left; column <= right; column += 1) {
      if (column < 0 || row < 0 || column >= LEVEL.width || row >= LEVEL.height) continue;
      if ((LEVEL.tiles[row * LEVEL.width + column] || 0) === 3) return true;
    }
  }
  return false;
}

function overlaps(ax: number, ay: number, aw: number, ah: number, bx: number, by: number, bw: number, bh: number): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

/** The WebAssembly physics kernel's exports (src/kernel.c); null runs the TypeScript path below. */
export interface PhysicsKernel {
  memory: { buffer: ArrayBuffer };
  kernel_body(): number;
  kernel_tiles(): number;
  kernel_move_body(width: number, height: number): void;
}
let kernel: PhysicsKernel | null = null;
let kernelBody: Float64Array | null = null;
export function physicsBackend(): string { return kernel ? "wasm" : "ts"; }
/** Loads the wasm kernel (uploads the level and the world constants once); pass null to return to TypeScript. */
export function useKernel(next: PhysicsKernel | null): void {
  kernel = null;
  kernelBody = null;
  if (!next) return;
  const body = new Float64Array(next.memory.buffer, next.kernel_body(), 16);
  body[8] = WORLD.gravity; body[9] = WORLD.runSpeed; body[10] = WORLD.jumpSpeed;
  body[11] = WORLD.width; body[12] = WORLD.height; body[13] = TILE; body[14] = LEVEL.width; body[15] = LEVEL.height;
  const tiles = new Uint8Array(next.memory.buffer, next.kernel_tiles(), 65536);
  for (let index = 0; index < LEVEL.tiles.length && index < 65536; index += 1) tiles[index] = LEVEL.tiles[index] || 0;
  kernel = next;
  kernelBody = body;
}

function moveBodyWasm(state: State, input: InputState, prefix: "" | "p2", width: number, height: number): void {
  const xKey = prefix === "" ? "playerX" : "p2X";
  const yKey = prefix === "" ? "playerY" : "p2Y";
  const vxKey = prefix === "" ? "vx" : "p2vx";
  const vyKey = prefix === "" ? "vy" : "p2vy";
  const groundKey = prefix === "" ? "onGround" : "p2OnGround";
  const body = kernelBody as Float64Array;
  body[0] = state[xKey]; body[1] = state[yKey]; body[2] = state[vxKey]; body[3] = state[vyKey];
  body[4] = state[groundKey] ? 1 : 0; body[5] = input.left ? 1 : 0; body[6] = input.right ? 1 : 0; body[7] = input.jump ? 1 : 0;
  (kernel as PhysicsKernel).kernel_move_body(width, height);
  state[xKey] = body[0]; state[yKey] = body[1]; state[vxKey] = body[2]; state[vyKey] = body[3]; state[groundKey] = body[4] !== 0;
}

function moveBody(state: State, input: InputState, prefix: "" | "p2", width: number, height: number): void {
  if (kernel) {
    moveBodyWasm(state, input, prefix, width, height);
    return;
  }
  const xKey = prefix === "" ? "playerX" : "p2X";
  const yKey = prefix === "" ? "playerY" : "p2Y";
  const vxKey = prefix === "" ? "vx" : "p2vx";
  const vyKey = prefix === "" ? "vy" : "p2vy";
  const groundKey = prefix === "" ? "onGround" : "p2OnGround";
  const direction = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  state[vxKey] = direction * WORLD.runSpeed;
  let nextX = state[xKey] + state[vxKey] / FIXED_STEP_HZ;
  if (nextX < 0) nextX = 0;
  if (nextX > WORLD.width - width) nextX = WORLD.width - width;
  if (boxHitsSolid(nextX, state[yKey], width, height)) {
    if (state[vxKey] > 0) nextX = Math.floor((nextX + width - 1) / TILE) * TILE - width;
    if (state[vxKey] < 0) nextX = Math.floor(nextX / TILE) * TILE + TILE;
    state[vxKey] = 0;
  }
  state[xKey] = nextX;
  const wantedJump = input.jump && state[groundKey];
  if (wantedJump) {
    state[vyKey] = -WORLD.jumpSpeed;
    state[groundKey] = false;
  }
  state[vyKey] += WORLD.gravity / FIXED_STEP_HZ;
  let nextY = state[yKey] + state[vyKey] / FIXED_STEP_HZ;
  if (boxHitsSolid(state[xKey], nextY, width, height)) {
    if (state[vyKey] > 0) {
      nextY = Math.floor((nextY + height - 1) / TILE) * TILE - height;
      state[groundKey] = true;
    } else {
      nextY = Math.floor(nextY / TILE) * TILE + TILE;
    }
    state[vyKey] = 0;
  } else if (state[vyKey] > 0 && !boxHitsSolid(state[xKey], nextY + 1, width, height)) {
    state[groundKey] = false;
  }
  state[yKey] = nextY;
}

function collectGems(state: State, prefix: "" | "p2", width: number, height: number): void {
  const xKey = prefix === "" ? "playerX" : "p2X";
  const yKey = prefix === "" ? "playerY" : "p2Y";
  for (const gem of state.gems) {
    if (gem.taken) continue;
    if (!overlaps(state[xKey], state[yKey], width, height, gem.x - 3, gem.y - 3, 6, 6)) continue;
    gem.taken = true;
    state.taken += 1;
    if (prefix === "") state.score += 1;
    else state.p2Score += 1;
  }
}

function respawn(state: State, prefix: "" | "p2"): void {
  if (prefix === "") {
    state.playerX = LEVEL.spawn.x;
    state.playerY = LEVEL.spawn.y;
    state.vx = 0;
    state.vy = 0;
    state.deaths += 1;
  } else {
    state.p2X = LEVEL.spawn.x + TILE * 2;
    state.p2Y = LEVEL.spawn.y;
    state.p2vx = 0;
    state.p2vy = 0;
  }
}

export function step(state: State, input: InputState, input2?: InputState): State {
  state.frame += 1;
  if (state.over) {
    if (input.start) {
      const reset = createState(state.seed);
      Object.assign(state, reset);
    }
    return state;
  }
  const width = TILE;
  const height = TILE * 2;
  moveBody(state, input, "", width, height);
  if (input2) moveBody(state, input2, "p2", width, height);
  collectGems(state, "", width, height);
  if (input2) collectGems(state, "p2", width, height);
  if (onSpike(state.playerX, state.playerY, width, height)) respawn(state, "");
  if (input2 && onSpike(state.p2X, state.p2Y, width, height)) respawn(state, "p2");
  if (state.playerX < -TILE * 4 || state.playerY > WORLD.height + TILE * 4) respawn(state, "");
  if (input2 && (state.p2X < -TILE * 4 || state.p2Y > WORLD.height + TILE * 4)) respawn(state, "p2");
  if (!state.over && overlaps(state.playerX, state.playerY, width, height, LEVEL.goal.x, LEVEL.goal.y, TILE, TILE * 2)) {
    state.over = true;
    state.clearedFrame = state.frame;
    state.message = state.score === state.gems.length ? "All gems collected. Level clear." : "Level clear with " + state.score + " of " + state.gems.length + " gems.";
  }
  return state;
}

export function cloneState(state: State): State {
  return JSON.parse(JSON.stringify(state)) as State;
}

export function frameSprites(state: State): Sprite[] {
  const sprites: Sprite[] = [];
  // Two generated background layers (rows 2874): the sky tile stretched over the screen and the
  // hill silhouette along the ground. Both are original generated art from assets/atlas.png.
  sprites.push({ id: "bg-sky", x: 0, y: 0, w: WORLD.width, h: WORLD.height, color: colorAt(0), asset: "bg-sky" });
  sprites.push({ id: "bg-hill", x: 0, y: Math.max(0, WORLD.ground - TILE * 4), w: WORLD.width, h: TILE * 4, color: colorAt(1), asset: "bg-hill" });
  for (let row = 0; row < LEVEL.height; row += 1) {
    for (let column = 0; column < LEVEL.width; column += 1) {
      const kind = LEVEL.tiles[row * LEVEL.width + column] || 0;
      if (kind === 0) continue;
      const asset = kind === 1 ? "tile-ground" : kind === 2 ? "tile-brick" : kind === 3 ? "tile-spike" : "tile-goal";
      sprites.push({ id: "tile-" + row + "-" + column, x: column * TILE, y: row * TILE, w: TILE, h: TILE, color: colorAt(kind), asset });
    }
  }
  sprites.push({ id: "goal", x: LEVEL.goal.x, y: LEVEL.goal.y, w: TILE, h: TILE * 2, color: colorAt(3), asset: "goal" });
  for (const gem of state.gems) if (!gem.taken) sprites.push({ id: gem.id, x: gem.x - TILE / 4, y: gem.y - TILE / 4, w: TILE / 2, h: TILE / 2, color: colorAt(2), asset: "gem" });
  const walk = Math.floor(state.frame / 8) % 2;
  sprites.push({ id: "player", x: Math.round(state.playerX), y: Math.round(state.playerY), w: TILE, h: TILE * 2, color: colorAt(3), asset: "player-" + walk });
  if (state.p2Score > 0 || state.p2X !== LEVEL.spawn.x + TILE * 2 || state.p2Y !== LEVEL.spawn.y) {
    sprites.push({ id: "player-2", x: Math.round(state.p2X), y: Math.round(state.p2Y), w: TILE, h: TILE * 2, color: colorAt(2), asset: "player-" + walk });
  }
  return sprites;
}

function colorCode(color: string): number {
  let value = 0;
  for (let index = 0; index < color.length; index += 1) value = (value * 31 + color.charCodeAt(index)) >>> 0;
  return value;
}

/** One unsigned 32-bit digest per frame, covering the state and the exact frame output. */
export function digest(state: State): number {
  const parts: number[] = [state.frame, state.playerX | 0, state.playerY | 0, state.score, state.taken, state.deaths, state.over ? 1 : 0, state.clearedFrame, state.vx | 0, state.vy | 0, state.levelDigest, state.p2X | 0, state.p2Y | 0, state.p2Score];
  for (const gem of state.gems) parts.push(gem.taken ? 1 : 0, gem.x | 0, gem.y | 0);
  for (const sprite of frameSprites(state)) parts.push(sprite.x | 0, sprite.y | 0, sprite.w | 0, sprite.h | 0, colorCode(sprite.color));
  let hash = 0x811c9dc5;
  for (const part of parts) hash = Math.imul(hash ^ (part >>> 0), 0x01000193) >>> 0;
  return hash >>> 0;
}

// The save is a fixed 32-byte battery-backed record: magic, version, frame, score, position,
// collected bitmask, deaths, level digest and a trailing checksum. The target pads it to its media.
const SAVE_BYTES = 32;
const SAVE_MAGIC = [79, 82, 86, 49];

export function encodeSave(state: State): Uint8Array {
  const bytes = new Uint8Array(SAVE_BYTES);
  bytes.set(SAVE_MAGIC, 0);
  const view = new DataView(bytes.buffer);
  view.setUint8(4, 1);
  view.setUint32(5, state.frame >>> 0, true);
  view.setUint32(9, state.score >>> 0, true);
  view.setInt16(13, state.playerX | 0, true);
  view.setInt16(15, state.playerY | 0, true);
  let taken = 0;
  state.gems.forEach((gem, index) => { if (gem.taken) taken |= 1 << index; });
  view.setUint16(17, taken, true);
  view.setUint8(19, state.over ? 1 : 0);
  view.setUint8(20, state.taken);
  view.setUint8(21, Math.min(255, state.deaths));
  view.setUint16(22, state.levelDigest & 0xffff, true);
  view.setUint32(28, state.seed >>> 0, true);
  let checksum = 0x811c9dc5;
  for (let index = 0; index < 24; index += 1) checksum = Math.imul(checksum ^ bytes[index], 0x01000193) >>> 0;
  view.setUint32(24, checksum >>> 0, true);
  return bytes;
}

export function decodeSave(bytes: Uint8Array): State | null {
  if (bytes.length < SAVE_BYTES) return null;
  for (let index = 0; index < 4; index += 1) if (bytes[index] !== SAVE_MAGIC[index]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(4) !== 1) return null;
  let checksum = 0x811c9dc5;
  for (let index = 0; index < 24; index += 1) checksum = Math.imul(checksum ^ bytes[index], 0x01000193) >>> 0;
  if (view.getUint32(24, true) !== (checksum >>> 0)) return null;
  const seed = view.getUint32(28, true) >>> 0;
  const state = createState(seed);
  state.frame = view.getUint32(5, true);
  state.score = view.getUint32(9, true);
  state.playerX = view.getInt16(13, true);
  state.playerY = view.getInt16(15, true);
  state.over = view.getUint8(19) === 1;
  state.taken = view.getUint8(20);
  state.deaths = view.getUint8(21);
  const taken = view.getUint16(17, true);
  state.gems.forEach((gem, index) => { gem.taken = (taken & (1 << index)) !== 0; });
  state.message = state.over ? "Restored after power-off." : "";
  return state;
}

export function saveLength(): number { return SAVE_BYTES; }
`;
