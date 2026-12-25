// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Game engine mode extras (specs/game-engine-mode.md, rows 2874, 2875, 2877, 2878, 2881, 2882,
 * 2883, 2884, 2885, 2886): generated assets, the level and tilemap data format, accessibility
 * settings, playtest reports, release and store kits, port matrices and the rollback netplay report.
 * Pure schemas and helpers; the Local Host performs every effect.
 */
import { z } from "zod";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/u);
const safeName = z.string().min(1).max(80);

// -------------------------------------------------------------------------------------------------
// Accessibility (row 2884).
// -------------------------------------------------------------------------------------------------

export const GAME_ACCESSIBILITY_PALETTES = ["default", "deuteranopia", "protanopia", "tritanopia", "high-contrast"] as const;
export const GAME_ACCESSIBILITY_ACTIONS = ["left", "right", "jump", "start"] as const;

export const gameAccessibilitySchema = z
  .object({
    version: z.literal(1),
    /** Action to key (KeyboardEvent.key). Only the four game actions can be remapped. */
    remap: z.record(z.enum(GAME_ACCESSIBILITY_ACTIONS), z.string().min(1).max(20)),
    /** Action to gamepad button index (0-15). */
    pad: z.record(z.enum(GAME_ACCESSIBILITY_ACTIONS), z.number().int().min(0).max(15)),
    palette: z.enum(GAME_ACCESSIBILITY_PALETTES),
    /** Simulation speed multiplier: 0.5 plays half speed, 2 plays double speed. */
    speed: z.number().min(0.25).max(4),
    captions: z.boolean(),
  })
  .strict();
export type GameAccessibility = z.output<typeof gameAccessibilitySchema>;

export const DEFAULT_GAME_ACCESSIBILITY: GameAccessibility = {
  version: 1,
  remap: { left: "ArrowLeft", right: "ArrowRight", jump: " ", start: "Enter" },
  pad: { left: 14, right: 15, jump: 0, start: 9 },
  palette: "default",
  speed: 1,
  captions: false,
};

// -------------------------------------------------------------------------------------------------
// Generated assets and the level/tilemap format (rows 2874, 2877).
// -------------------------------------------------------------------------------------------------

export const gameAtlasEntrySchema = z
  .object({ id: safeName, x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1).max(1024), h: z.number().int().min(1).max(1024) })
  .strict();

export const gameAssetManifestSchema = z
  .object({
    version: z.literal(1),
    generator: z.string().min(1).max(120),
    /** `procedural-local` is the deterministic local generator; `engine-image-model` is a real model. */
    source: z.enum(["procedural-local", "engine-image-model"]),
    tileSize: z.number().int().min(4).max(64),
    palette: z.array(hexColor).min(1).max(256),
    atlas: z.object({ asset: z.string().min(1).max(1024), width: z.number().int().min(1).max(4096), height: z.number().int().min(1).max(4096), entries: z.array(gameAtlasEntrySchema).min(1).max(512) }).strict(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type GameAssetManifest = z.output<typeof gameAssetManifestSchema>;

export const gameItemPlacementSchema = z.object({ id: safeName, x: z.number().int().min(0).max(65536), y: z.number().int().min(0).max(65536) }).strict();

export const gameLevelSchema = z
  .object({
    version: z.literal(1),
    name: safeName,
    width: z.number().int().min(8).max(256),
    height: z.number().int().min(8).max(256),
    tileSize: z.number().int().min(4).max(64),
    /** Row-major tile indices. 0 is empty; 1 ground, 2 brick, 3 spike, 4 goal. */
    tiles: z.array(z.number().int().min(0).max(15)),
    spawn: z.object({ x: z.number().int().min(0).max(65536), y: z.number().int().min(0).max(65536) }).strict(),
    gems: z.array(gameItemPlacementSchema).max(64),
    goal: z.object({ x: z.number().int().min(0).max(65536), y: z.number().int().min(0).max(65536) }).strict(),
  })
  .strict()
  .superRefine((level, ctx) => {
    if (level.tiles.length !== level.width * level.height) {
      ctx.addIssue({ code: "custom", message: `tiles has ${level.tiles.length} entries; ${level.width}x${level.height} needs ${level.width * level.height}` });
    }
  });
export type GameLevel = z.output<typeof gameLevelSchema>;

export const GAME_TILE_KINDS = ["empty", "ground", "brick", "spike", "goal"] as const;

/** The default level: the same 320x180 world the engine shipped with, as editable tiles. */
export function defaultGameLevel(tileSize = 16): GameLevel {
  const width = Math.floor(320 / tileSize);
  const height = Math.floor(180 / tileSize);
  const tiles = Array.from({ length: width * height }, () => 0);
  const row = Math.floor((156 - tileSize) / tileSize) + 1;
  for (let x = 0; x < width; x += 1) {
    for (let y = row; y < height; y += 1) tiles[y * width + x] = 1;
  }
  // A small platform two tiles above the ground.
  for (let x = 6; x < 10; x += 1) tiles[(row - 2) * width + x] = 2;
  const ground = row * tileSize;
  return {
    version: 1,
    name: "level-1",
    width,
    height,
    tileSize,
    tiles,
    spawn: { x: 20, y: ground - tileSize * 2 },
    gems: [
      { id: "gem-0", x: 64, y: ground - tileSize },
      { id: "gem-1", x: 104, y: ground - tileSize * 3 },
      { id: "gem-2", x: 140, y: ground - tileSize },
      { id: "gem-3", x: 180, y: ground - tileSize * 2 },
      { id: "gem-4", x: 216, y: ground - tileSize },
    ],
    goal: { x: 296, y: ground - tileSize * 2 },
  };
}

/** A stable digest of a level used by the core's status and by the editor's save response. */
export function levelDigest(level: GameLevel): number {
  let hash = 0x811c9dc5;
  const text = `${level.name}|${level.width}x${level.height}|${level.tiles.join(",")}|${level.gems.map((gem) => `${gem.x},${gem.y}`).join(";")}|${level.goal.x},${level.goal.y}`;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash >>> 0;
}

// -------------------------------------------------------------------------------------------------
// Playtest agent (row 2878).
// -------------------------------------------------------------------------------------------------

export const GAME_PLAYTEST_STRATEGIES = ["search", "random"] as const;
export const GAME_FINDING_KINDS = ["crash", "softlock", "unreachable", "balance"] as const;
export const GAME_MAX_PLAYTEST_FRAMES = 200_000;

export const gamePlaytestFindingSchema = z
  .object({
    id: z.string().min(1).max(80),
    kind: z.enum(GAME_FINDING_KINDS),
    frame: z.number().int().min(0).max(10_000_000),
    message: z.string().min(1).max(2000),
    /** The recorded gameplay video and the second inside it where the finding was observed. */
    evidence: z.object({ video: z.string().min(1).max(1024), atSeconds: z.number().min(0).max(3600) }).strict(),
  })
  .strict();

export const gamePlaytestReportSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^playtest-[a-z0-9-]{1,60}$/u),
    projectId: z.string().regex(/^g-[a-f0-9]{8}$/u),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime(),
    seed: z.number().int().min(0).max(2_147_483_647),
    strategy: z.enum(GAME_PLAYTEST_STRATEGIES),
    frames: z.number().int().min(1).max(GAME_MAX_PLAYTEST_FRAMES),
    cleared: z.boolean(),
    score: z.number().int().min(0).max(1_000_000),
    gemsTotal: z.number().int().min(0).max(64),
    gemsCollected: z.number().int().min(0).max(64),
    framesToClear: z.number().int().min(0).max(GAME_MAX_PLAYTEST_FRAMES).nullable(),
    /** Difficulty balance: frame indices where each gem was collected. */
    gemFrames: z.array(z.number().int().min(0).max(GAME_MAX_PLAYTEST_FRAMES)).max(64),
    findings: z.array(gamePlaytestFindingSchema).max(64),
    video: z.object({ path: z.string().min(1).max(1024), bytes: z.number().int().min(0).max(64 * 1024 * 1024), seconds: z.number().min(0).max(3600) }).strict(),
  })
  .strict();
export type GamePlaytestFinding = z.output<typeof gamePlaytestFindingSchema>;
export type GamePlaytestReport = z.output<typeof gamePlaytestReportSchema>;

// -------------------------------------------------------------------------------------------------
// Release kit, store packaging and one-design-many-targets (rows 2881, 2885, 2886).
// -------------------------------------------------------------------------------------------------

export const gameReleaseKitSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^release-[a-z0-9-]{1,60}$/u),
    createdAt: z.string().datetime(),
    target: z.string().min(1).max(40),
    // Project-relative paths to the artifacts.
    discImage: z.string().min(1).max(1024),
    label: z.string().min(1).max(1024),
    boxArt: z.string().min(1).max(1024),
    manual: z.string().min(1).max(1024),
    app: z.string().min(1).max(1024),
    signed: z.boolean(),
    caseFormat: z.string().min(1).max(120),
    files: z.array(z.string().min(1).max(1024)).max(200),
  })
  .strict();
export type GameReleaseKit = z.output<typeof gameReleaseKitSchema>;

export const gameStoreKitSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^store-[a-z0-9-]{1,60}$/u),
    createdAt: z.string().datetime(),
    signed: z.boolean(),
    stores: z.array(
      z.object({ id: z.enum(["mac-app-store", "steam", "itch", "homebrew"]), files: z.array(z.string().min(1).max(1024)).max(200), note: z.string().min(1).max(2000) }).strict(),
    ).min(1).max(4),
    screenshots: z.array(z.string().min(1).max(1024)).max(12),
    trailer: z.string().min(1).max(1024).nullable(),
  })
  .strict();
export type GameStoreKit = z.output<typeof gameStoreKitSchema>;

export const gamePortTargetSchema = z
  .object({
    target: z.enum(["macos-native", "ios-simulator", "appletv", "android", "web", "console-style"]),
    label: z.string().min(1).max(120),
    projectId: z.string().regex(/^g-[a-f0-9]{8}$/u),
    folder: z.string().min(1).max(1024),
    buildId: z.string().regex(/^build-[a-f0-9]{8}$/u).nullable(),
    buildOk: z.boolean(),
    nativePath: z.string().max(2048).nullable(),
    fidelity: z.enum(["native", "emulated", "build-only"]),
    keeps: z.array(z.string().min(1).max(400)).max(40),
    adapts: z.array(z.string().min(1).max(400)).max(40),
    notes: z.string().max(2000),
  })
  .strict();

export const gamePortMatrixSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^port-[a-z0-9-]{1,60}$/u),
    createdAt: z.string().datetime(),
    design: z.object({ name: z.string().min(1).max(80), sourceProjectId: z.string().regex(/^g-[a-f0-9]{8}$/u), designSha256: z.string().regex(/^[a-f0-9]{64}$/u), levelDigest: z.number().int().min(0).max(4_294_967_295) }).strict(),
    targets: z.array(gamePortTargetSchema).min(1).max(6),
  })
  .strict();
export type GamePortTarget = z.output<typeof gamePortTargetSchema>;
export type GamePortMatrix = z.output<typeof gamePortMatrixSchema>;

// -------------------------------------------------------------------------------------------------
// Rollback netplay report (row 2882).
// -------------------------------------------------------------------------------------------------

export const gameNetplayReportSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^netplay-[a-z0-9-]{1,60}$/u),
    createdAt: z.string().datetime(),
    mode: z.enum(["rollback", "local-coop"]),
    frames: z.number().int().min(1).max(100_000),
    latencyFrames: z.number().int().min(0).max(60),
    lossPercent: z.number().min(0).max(100),
    rollbacks: z.number().int().min(0).max(1_000_000),
    resimulatedFrames: z.number().int().min(0).max(10_000_000),
    maxRollbackDepth: z.number().int().min(0).max(120),
    digestMatch: z.boolean(),
    finalDigestA: z.number().int().min(0).max(4_294_967_295),
    finalDigestB: z.number().int().min(0).max(4_294_967_295),
    players: z.number().int().min(1).max(2),
    /** `udp`: two clients exchanging datagrams over real loopback sockets through an impairment relay. */
    transport: z.enum(["simulated", "udp"]).optional(),
    /** Datagram counts of a `udp` session: what the clients sent, what the relay delivered and dropped. */
    network: z.object({ sent: z.number().int().min(0), delivered: z.number().int().min(0), dropped: z.number().int().min(0), latencyMs: z.number().min(0).max(2000), jitterMs: z.number().min(0).max(2000) }).strict().optional(),
    notes: z.array(z.string().min(1).max(400)).max(20),
  })
  .strict();
export type GameNetplayReport = z.output<typeof gameNetplayReportSchema>;

// -------------------------------------------------------------------------------------------------
// Performance samples (row 2846) and screenshots for store kits.
// -------------------------------------------------------------------------------------------------

export const gamePerformanceSampleSchema = z
  .object({
    version: z.literal(1),
    renderer: z.string().min(1).max(40),
    frames: z.number().int().min(1).max(100_000),
    targetFps: z.number().int().min(1).max(240),
    /** Raw frame durations in milliseconds, one per rendered frame. */
    frameTimesMs: z.array(z.number().min(0).max(10_000)).min(1).max(100_000),
    p50Ms: z.number().min(0).max(10_000),
    p95Ms: z.number().min(0).max(10_000),
    p99Ms: z.number().min(0).max(10_000),
    memoryBytes: z.number().int().min(0).max(1024 * 1024 * 1024 * 64).nullable(),
    hardware: z.string().min(1).max(200),
  })
  .strict();
export type GamePerformanceSample = z.output<typeof gamePerformanceSampleSchema>;
