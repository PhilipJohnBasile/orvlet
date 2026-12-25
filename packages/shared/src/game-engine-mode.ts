// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- one module holds the whole game-engine protocol (targets, projects, runs, replays, debugger and editor views) so Host and renderer share a single validated contract. */
// Copyright 2026 Orvlet contributors.
/**
 * Game engine mode: the project, target, run, replay, save and hardware-constraint contract
 * (specs/game-engine-mode.md, rows 2845, 2848, 2849, 2876, 2879, 2883, 2887). Pure: no I/O and no
 * processes. The Local Host validates and performs every effect; the renderer only draws records.
 *
 * A game project is a directory the user chose inside the task's workspace. Its engine is generated
 * for that game (hand-written TypeScript compiled by the local esbuild toolchain), its target is one
 * of the catalog entries below, and every persisted record is versioned and parsed, never guessed.
 */
import { z } from "zod";
import type { GameConstraintResult } from "./game-engine-constraints.js";
import {
  gameAccessibilitySchema,
  gameLevelSchema,
  gamePlaytestReportSchema,
  type GameAccessibility,
  type GameAssetManifest,
  type GameLevel,
  type GameNetplayReport,
  type GamePerformanceSample,
  type GamePlaytestReport,
  type GamePortMatrix,
  type GameReleaseKit,
  type GameStoreKit,
} from "./game-engine-extras.js";

/** The targets a game can be started for. `console-style` is the licensed-SDK-free fallback. */
export const GAME_TARGET_IDS = [
  "macos-native",
  "ios-simulator",
  "appletv",
  "android",
  "web",
  "console-style",
] as const;
export type GameTargetId = (typeof GAME_TARGET_IDS)[number];

export type GameTargetFamily = "macos" | "ios" | "tvos" | "android" | "web" | "console";
export type GameTargetFidelity = "native" | "emulated" | "build-only";

export interface GameTargetDefinition {
  id: GameTargetId;
  label: string;
  family: GameTargetFamily;
  /** What builds and runs it on this Mac; the Host resolves the commands from found tools. */
  toolchain: { build: string; run: string; requires: readonly string[] };
  /** How the engine is shaped for that target: graphics API, input and packaging. */
  shape: { graphics: string; input: string; packaging: string; frameBudgetMs: number; memoryBudgetMb: number };
  fidelity: GameTargetFidelity;
  /** `true` when this slice can build and run the target end to end. */
  runnableHere: boolean;
  detail: string;
}

/**
 * The six choices row 2849 asks for. `runnableHere` is deliberately honest: this slice builds and
 * runs the portable TypeScript engine for `web` and `console-style`; the native targets keep their
 * record, detected toolchain and shaped design, and refuse a build with the exact missing piece.
 */
export const GAME_TARGETS: readonly GameTargetDefinition[] = [
  {
    id: "macos-native",
    label: "Native Mac",
    family: "macos",
    toolchain: { build: "swift build -c release", run: "open <app>", requires: ["swift"] },
    shape: { graphics: "Metal", input: "Gamepad and keyboard through GCController", packaging: "Self-contained .app", frameBudgetMs: 8.3, memoryBudgetMb: 512 },
    fidelity: "native",
    runnableHere: false,
    detail: "The native Swift/Metal host is not in this slice; Web and console-style run today.",
  },
  {
    id: "ios-simulator",
    label: "Native iPhone/iPad",
    family: "ios",
    toolchain: { build: "xcodebuild -sdk iphonesimulator", run: "xcrun simctl install/launch", requires: ["xcodebuild", "xcrun"] },
    shape: { graphics: "Metal", input: "Touch and GCController", packaging: "Signed simulator .app", frameBudgetMs: 8.3, memoryBudgetMb: 768 },
    fidelity: "native",
    runnableHere: true,
    detail: "A UIKit + WKWebView host is compiled with the iphonesimulator SDK, signed ad-hoc and launched in an iOS Simulator device by `exportIos`.",
  },
  {
    id: "appletv",
    label: "Apple TV (controller-first)",
    family: "tvos",
    toolchain: { build: "xcodebuild -sdk appletvos", run: "xcrun simctl install/launch", requires: ["xcodebuild", "xcrun"] },
    shape: { graphics: "Metal", input: "Focus engine and GCController, TV-distance UI", packaging: "Signed tvOS .app", frameBudgetMs: 16.6, memoryBudgetMb: 1024 },
    fidelity: "native",
    runnableHere: true,
    detail: "The game's portable core runs in JavaScriptCore inside a tvOS app (tvOS has no WebKit) that draws with CoreGraphics; `exportTvos` launches it in a tvOS Simulator.",
  },
  {
    id: "android",
    label: "Android (NDK/Vulkan)",
    family: "android",
    toolchain: { build: "ndk-build NDK_PROJECT_PATH=. APP_ABI=arm64-v8a", run: "emulator -avd <avd> + adb install", requires: ["ndk-build", "adb", "emulator"] },
    shape: { graphics: "Vulkan", input: "Touch and gamepad through InputDevice", packaging: "APK for arm64-v8a", frameBudgetMs: 16.6, memoryBudgetMb: 1024 },
    fidelity: "native",
    runnableHere: true,
    detail: "An APK is built with the Android SDK tools (aapt2, javac, d8, apksigner) around a WebView of the game, installed in an arm64 Android Emulator AVD and launched by `exportAndroid`. The Vulkan-backed renderer is the WebView's WebGL2/ANGLE path; no NDK native activity is generated.",
  },
  {
    id: "web",
    label: "Web (WebAssembly-capable, WebGPU)",
    family: "web",
    toolchain: { build: "Orvlet local TypeScript build (Node type stripper)", run: "Orvlet browser pane on 127.0.0.1", requires: [] },
    shape: { graphics: "WebGPU with a WebGL2 fallback, WebAudio", input: "Keyboard and Gamepad API", packaging: "Static site that plays offline", frameBudgetMs: 16.6, memoryBudgetMb: 256 },
    fidelity: "native",
    runnableHere: true,
    detail: "A from-scratch TypeScript engine bundled by the local esbuild toolchain; WebGPU with a WebGL2 fallback, WebAudio, and a static export.",
  },
  {
    id: "console-style",
    label: "Console-style (controller-first, portable core)",
    family: "console",
    toolchain: { build: "Orvlet local TypeScript build (portable core)", run: "Orvlet browser pane, fullscreen", requires: [] },
    shape: { graphics: "WebGL2/WebGPU with a hardware-constraint gate", input: "Controller first, keyboard fallback", packaging: "Portable core plus a static build", frameBudgetMs: 16.6, memoryBudgetMb: 128 },
    fidelity: "build-only",
    runnableHere: true,
    detail: "Controller-first fullscreen with the portable engine core. A real console build needs the platform holder's licensed SDK, which the owner must supply; until then it stays console-style.",
  },
] as const;

export function gameTarget(id: string): GameTargetDefinition | undefined {
  return GAME_TARGETS.find((target) => target.id === id);
}

/** A target record as persisted: the catalog entry plus what was found on this Mac at selection time. */
export const gameTargetRecordSchema = z
  .object({
    id: z.enum(GAME_TARGET_IDS),
    label: z.string().min(1).max(120),
    family: z.enum(["macos", "ios", "tvos", "android", "web", "console"]),
    fidelity: z.enum(["native", "emulated", "build-only"]),
    shape: z
      .object({
        graphics: z.string().max(200),
        input: z.string().max(200),
        packaging: z.string().max(200),
        frameBudgetMs: z.number().positive().max(1000),
        memoryBudgetMb: z.number().int().positive().max(65536),
      })
      .strict(),
    tools: z.array(
      z.object({ name: z.string().min(1).max(80), path: z.string().min(1).max(4096).nullable(), found: z.boolean() }).strict(),
    ),
    selectedAt: z.string().datetime(),
  })
  .strict();
export type GameTargetRecord = z.output<typeof gameTargetRecordSchema>;

export {
  GAME_HARDWARE_PROFILES,
  checkSceneConstraints,
  gameSceneSchema,
  gameSceneSpriteSchema,
  hardwareProfile,
  saveBackendForTarget,
  saveCapacityBytes,
} from "./game-engine-constraints.js";
export type {
  GameConstraintResult,
  GameConstraintViolation,
  GameHardwareProfile,
  GameSaveBackend,
  GameSaveMedia,
  GameScene,
} from "./game-engine-constraints.js";
export {
  DEFAULT_GAME_ACCESSIBILITY,
  GAME_ACCESSIBILITY_ACTIONS,
  GAME_ACCESSIBILITY_PALETTES,
  GAME_FINDING_KINDS,
  GAME_PLAYTEST_STRATEGIES,
  GAME_TILE_KINDS,
  defaultGameLevel,
  gameAccessibilitySchema,
  gameAssetManifestSchema,
  gameLevelSchema,
  gamePlaytestReportSchema,
  levelDigest,
} from "./game-engine-extras.js";
export type {
  GameAccessibility,
  GameAssetManifest,
  GameLevel,
  GameNetplayReport,
  GamePerformanceSample,
  GamePlaytestFinding,
  GamePlaytestReport,
  GamePortMatrix,
  GamePortTarget,
  GameReleaseKit,
  GameStoreKit,
} from "./game-engine-extras.js";

// -------------------------------------------------------------------------------------------------
// Deterministic replays (row 2879).
// -------------------------------------------------------------------------------------------------

export const GAME_REPLAY_MAX_FRAMES = 100_000;
export const gameReplayActionSchema = z.enum(["left", "right", "jump", "start"]);
export type GameReplayAction = z.output<typeof gameReplayActionSchema>;

export const gameReplayInputSchema = z
  .object({ frame: z.number().int().min(0).max(GAME_REPLAY_MAX_FRAMES), action: gameReplayActionSchema, pressed: z.boolean() })
  .strict();

export const gameReplaySchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^replay-[a-z0-9-]{1,60}$/u),
    projectId: z.string().regex(/^g-[a-f0-9]{8}$/u),
    target: z.enum(GAME_TARGET_IDS),
    createdAt: z.string().datetime(),
    seed: z.number().int().min(0).max(2_147_483_647),
    frames: z.number().int().min(1).max(GAME_REPLAY_MAX_FRAMES),
    inputs: z.array(gameReplayInputSchema).max(200_000),
    /** One digest per frame; the frame output and state share it (see the engine core). */
    digests: z.array(z.number().int().min(0).max(4_294_967_295)).min(1).max(GAME_REPLAY_MAX_FRAMES),
    /** The save bytes at the moment recording began, so a run resumed after a power-off replays exactly. */
    startBytes: z.string().min(1).max(2 * 1024 * 1024).optional(),
    engineSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    mods: z.array(z.string().min(1).max(80)).max(32),
  })
  .strict();
export type GameReplay = z.output<typeof gameReplaySchema>;

export interface GameReplayResult {
  ok: boolean;
  replayId: string;
  frames: number;
  matchedFrames: number;
  divergence?: { frame: number; expected: number; actual: number };
  finalScore: number;
  durationMs: number;
}

// -------------------------------------------------------------------------------------------------
// Project, build and run records.
// -------------------------------------------------------------------------------------------------

export const GAME_PROJECT_VERSION = 1;
export const GAME_BUILD_MAX_FILES = 4096;
export const GAME_RUN_LOG_MAX_BYTES = 512 * 1024;

export const gameBuildRecordSchema = z
  .object({
    id: z.string().regex(/^build-[a-f0-9]{8}$/u),
    stage: z.enum(["constraints", "build", "replays", "done"]),
    ok: z.boolean(),
    message: z.string().max(4096),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime(),
    durationMs: z.number().int().min(0),
    digest: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
    logPath: z.string().min(1).max(4096),
    violations: z.array(z.unknown()).max(200),
    replayFailures: z.array(z.object({ replayId: z.string().max(80), frame: z.number().int().min(0), message: z.string().max(1024) }).strict()).max(200),
    files: z.array(z.string().min(1).max(1024)).max(GAME_BUILD_MAX_FILES),
  })
  .strict();
export type GameBuildRecord = z.output<typeof gameBuildRecordSchema>;

export const GAME_RUN_STATES = ["starting", "running", "stopped", "crashed", "interrupted"] as const;
export type GameRunState = (typeof GAME_RUN_STATES)[number];

export const gameRunRecordSchema = z
  .object({
    runId: z.string().regex(/^run-[a-f0-9]{8}$/u),
    projectId: z.string().regex(/^g-[a-f0-9]{8}$/u),
    target: z.enum(GAME_TARGET_IDS),
    state: z.enum(GAME_RUN_STATES),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().nullable(),
    generation: z.number().int().min(1).max(10_000),
    buildId: z.string().regex(/^build-[a-f0-9]{8}$/u).nullable(),
    renderer: z.string().max(40).nullable(),
    frames: z.number().int().min(0).nullable(),
    fps: z.number().min(0).max(1000).nullable(),
    score: z.number().int().min(0).nullable(),
    mods: z.array(z.string().min(1).max(80)).max(32),
    replayIds: z.array(z.string().min(1).max(80)).max(200),
    logPath: z.string().min(1).max(4096),
    url: z.string().max(2048).nullable(),
  })
  .strict();
export type GameRunRecord = z.output<typeof gameRunRecordSchema>;

export const gameProjectSchema = z
  .object({
    version: z.literal(GAME_PROJECT_VERSION),
    id: z.string().regex(/^g-[a-f0-9]{8}$/u),
    name: z.string().min(1).max(80),
    /** Project-relative folder, e.g. `game/star-runner`. Never absolute in the record. */
    folder: z.string().min(1).max(1024),
    target: z.enum(GAME_TARGET_IDS),
    hardwareProfile: z.string().max(40),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    designPath: z.string().min(1).max(1024),
    designSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    targetRecord: gameTargetRecordSchema,
    builds: z.array(gameBuildRecordSchema).max(200),
    saves: z.array(z.object({ slot: z.string().min(1).max(80), backend: z.enum(["cartridge-sram", "memory-card", "disc", "file"]), bytes: z.number().int().min(0).max(1024 * 1024), digest: z.string().regex(/^[a-f0-9]{64}$/u), savedAt: z.string().datetime() }).strict()).max(200),
    mods: z.array(z.string().min(1).max(80)).max(32),
    lastRun: gameRunRecordSchema.nullable(),
    /** Row 2884: remapping, colour-blind palette, speed and captions, persisted per game. */
    accessibility: gameAccessibilitySchema.optional(),
    /** Row 2877: the digest of the level the last build bundled. */
    levelDigest: z.number().int().min(0).max(4_294_967_295).optional(),
    /** Row 2874: where the art came from (`procedural-local` or a real local model). */
    assetSource: z.enum(["procedural-local", "engine-image-model"]).optional(),
    /** Rows 2847/2849: the last standalone macOS export. */
    nativePath: z.string().min(1).max(2048).optional(),
    /** Row 2882: local co-op is a per-target capability. */
    localCoop: z.boolean().optional(),
  })
  .strict();
export type GameProject = z.output<typeof gameProjectSchema>;

/** A save envelope the running game posts to, and reads from, the Host. */
export const gameSaveEnvelopeSchema = z
  .object({
    version: z.literal(1),
    slot: z.string().min(1).max(80),
    backend: z.enum(["cartridge-sram", "memory-card", "disc", "file"]),
    bytesBase64: z.string().min(1).max(2 * 1024 * 1024),
    stateDigest: z.number().int().min(0).max(4_294_967_295),
    savedAt: z.string().datetime(),
  })
  .strict();
export type GameSaveEnvelope = z.output<typeof gameSaveEnvelopeSchema>;

// -------------------------------------------------------------------------------------------------
// Service requests and responses. The Local Host validates every field; the renderer is untrusted.
// -------------------------------------------------------------------------------------------------

const projectId = z.string().regex(/^g-[a-f0-9]{8}$/u);

export const gameEngineRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status") }).strict(),
  z.object({ kind: z.literal("toolchains") }).strict(),
  z.object({ kind: z.literal("list") }).strict(),
  z.object({ kind: z.literal("create"), name: z.string().min(1).max(60), target: z.enum(GAME_TARGET_IDS), hardwareProfile: z.string().max(40).optional() }).strict(),
  z.object({ kind: z.literal("read"), projectId }).strict(),
  z.object({ kind: z.literal("selectTarget"), projectId, target: z.enum(GAME_TARGET_IDS), hardwareProfile: z.string().max(40).optional() }).strict(),
  z.object({ kind: z.literal("check"), projectId }).strict(),
  z.object({ kind: z.literal("build"), projectId }).strict(),
  z.object({ kind: z.literal("play"), projectId, renderer: z.enum(["auto", "webgpu", "webgl2"]).optional() }).strict(),
  z.object({ kind: z.literal("stop"), projectId, runId: z.string().regex(/^run-[a-f0-9]{8}$/u).optional() }).strict(),
  z.object({ kind: z.literal("listReplays"), projectId }).strict(),
  z.object({ kind: z.literal("runReplays"), projectId }).strict(),
  z.object({ kind: z.literal("export"), projectId }).strict(),
  z.object({ kind: z.literal("readSave"), projectId, slot: z.string().min(1).max(80) }).strict(),
  z.object({ kind: z.literal("writeSave"), projectId, slot: z.string().min(1).max(80), bytesBase64: z.string().min(1).max(2 * 1024 * 1024), stateDigest: z.number().int().min(0).max(4_294_967_295) }).strict(),
  z.object({ kind: z.literal("setMods"), projectId, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("readLog"), projectId, runId: z.string().regex(/^run-[a-f0-9]{8}$/u).optional() }).strict(),
  // Extras: generated art, the level editor, accessibility, playtests, export, kits, ports and netplay.
  z.object({ kind: z.literal("generateAssets"), projectId, seed: z.number().int().min(0).max(2_147_483_647).optional(), source: z.enum(["procedural-local", "engine-image-model"]).optional() }).strict(),
  z.object({ kind: z.literal("assets"), projectId }).strict(),
  z.object({ kind: z.literal("editor"), projectId }).strict(),
  z.object({ kind: z.literal("closeEditor"), projectId }).strict(),
  z.object({ kind: z.literal("saveLevel"), projectId, level: gameLevelSchema }).strict(),
  z.object({ kind: z.literal("readLevel"), projectId }).strict(),
  z.object({ kind: z.literal("setAccessibility"), projectId, accessibility: gameAccessibilitySchema }).strict(),
  z.object({ kind: z.literal("savePlaytest"), projectId, report: gamePlaytestReportSchema, videoBase64: z.string().min(1).max(48 * 1024 * 1024) }).strict(),
  z.object({ kind: z.literal("listPlaytests"), projectId }).strict(),
  z.object({ kind: z.literal("exportNative"), projectId }).strict(),
  z.object({ kind: z.literal("exportIos"), projectId, deviceName: z.string().min(1).max(80).optional() }).strict(),
  z.object({ kind: z.literal("exportTvos"), projectId, deviceName: z.string().min(1).max(80).optional() }).strict(),
  z.object({ kind: z.literal("exportAndroid"), projectId, avd: z.string().min(1).max(80).optional() }).strict(),
  z.object({ kind: z.literal("savePerformance"), projectId, sample: z.object({ renderer: z.string().min(1).max(40), frames: z.number().int().min(1).max(100_000), targetFps: z.number().int().min(1).max(240), frameTimesMs: z.array(z.number().min(0).max(10_000)).min(1).max(100_000), memoryBytes: z.number().int().min(0).max(1024 * 1024 * 1024 * 64).nullable() }).strict() }).strict(),
  z.object({ kind: z.literal("buildRelease"), projectId }).strict(),
  z.object({ kind: z.literal("buildStore"), projectId, screenshots: z.array(z.string().min(1).max(16 * 1024 * 1024)).max(8).optional() }).strict(),
  z.object({ kind: z.literal("port"), projectId, targets: z.array(z.enum(GAME_TARGET_IDS)).min(1).max(6).optional() }).strict(),
  z.object({ kind: z.literal("netplay"), projectId, frames: z.number().int().min(1).max(100_000).optional(), latencyFrames: z.number().int().min(0).max(60).optional(), lossPercent: z.number().min(0).max(100).optional(), transport: z.enum(["simulated", "udp"]).optional() }).strict(),
  z.object({ kind: z.literal("setLocalCoop"), projectId, enabled: z.boolean() }).strict(),
  // Emulator debugger capture (row 2880): build the project's console source, run it briefly in the
  // user's libmgba and return the decoded tile, background, sprite and palette views plus the
  // per-frame cycle counts. The source is a project-relative path; the Host refuses anything outside.
  z.object({ kind: z.literal("debugger"), projectId, source: z.string().min(1).max(512), frames: z.number().int().min(1).max(3600).optional() }).strict(),
  // Per-engine generated level editor (row 2877): opens the editor generated for the bespoke
  // engine in `dir` (project-relative) and its own level format; a save passes that engine's check.
  z.object({ kind: z.literal("engineEditor"), projectId, dir: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("closeEngineEditor"), projectId }).strict(),
]);
export type GameEngineRequest = z.input<typeof gameEngineRequestSchema>;
export type GameEngineParsedRequest = z.output<typeof gameEngineRequestSchema>;

export interface GameToolchainView {
  id: GameTargetId;
  label: string;
  runnableHere: boolean;
  tools: { name: string; path: string | null; found: boolean }[];
  detail: string;
}

export interface GamePlayView {
  run: GameRunRecord;
  /** The loopback preview URL, with the per-run token, while the run is alive. */
  url: string | null;
  /** A native-target run launches the exported app's self-test instead of a preview. */
  native?: { path: string; frames: number; renderer: string; fps: number; selfTestPath: string };
}

export interface GameEditorView {
  url: string;
  level: GameLevel;
  digest: number;
}

/** The editor generated for one bespoke engine's own level format (row 2877). */
export interface GameEngineEditorView {
  url: string;
  /** The engine's level format: OLVL (Swift tile engine) or OFLD (C++ flight engine). */
  format: "OLVL" | "OFLD";
  /** Project-relative path of the level file the editor reads and writes. */
  levelPath: string;
}

/** One emulated sprite as the debugger panel shows it (row 2880). Colours are `#rrggbb`. */
export interface GameDebuggerSprite {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tile: number;
  palette: string;
  /** The hardware draws it: sprites on, not disabled, overlapping the screen. */
  onScreen: boolean;
  /** Pixels whose colour index is not transparent. */
  opaquePixels: number;
  colours: string[];
}

export interface GameDebuggerPalette {
  name: string;
  /** Register value or address the colours came from. */
  source: string;
  colours: string[];
}

/**
 * One bounded emulator debugger capture (row 2880, specs/game-engine-mode.md "Emulator debugger
 * tools"). A read-only projection of a short emulated run: the Host keeps no session for it and
 * the renderer keeps no truth beyond showing it. Pictures are base64 PNG data, like the playtest
 * video; each is a small enlarged console view.
 */
export interface GameDebuggerView {
  platform: "gb" | "gba";
  /** Project-relative path of the built ROM. */
  rom: string;
  title: string;
  frame: number;
  cycles: number;
  displayOn: boolean;
  spritesOn: boolean;
  backgroundOn: boolean;
  registers: Record<string, number>;
  palettes: GameDebuggerPalette[];
  /** Sprites the hardware draws or that hold visible pixels, at most 64. */
  sprites: GameDebuggerSprite[];
  tilesWithPixels: number;
  tilesTotal: number;
  cyclesPerFrame: {
    frameBudget: number;
    meanActive: number;
    maxActive: number;
    /** Share of the frame the CPU spent executing instead of halted, 0-100. */
    meanLoadPercent: number;
    /** Measured frames in which the CPU never idled. */
    saturatedFrames: number;
    framesMeasured: number;
  };
  images: {
    screenPngBase64: string;
    tilesPngBase64: string;
    spritesPngBase64: string;
    palettesPngBase64: string;
    backgroundPngBase64: string | null;
  };
}

export type GameEngineResponse =
  | { kind: "status"; projects: GameProject[]; toolchains: GameToolchainView[] }
  | { kind: "toolchains"; toolchains: GameToolchainView[] }
  | { kind: "projects"; projects: GameProject[] }
  | { kind: "project"; project: GameProject }
  | { kind: "check"; result: GameConstraintResult }
  | { kind: "build"; result: GameBuildRecord; project: GameProject }
  | { kind: "play"; view: GamePlayView; project: GameProject }
  | { kind: "stopped"; run: GameRunRecord; project: GameProject; replays: string[] }
  | { kind: "replays"; replays: GameReplay[]; results: GameReplayResult[] }
  | { kind: "export"; path: string; files: number }
  | { kind: "save"; save: GameSaveEnvelope | null }
  | { kind: "saved"; save: GameSaveEnvelope; project: GameProject }
  | { kind: "log"; runId: string; path: string; text: string }
  | { kind: "assets"; manifest: GameAssetManifest | null; files: string[] }
  | { kind: "editor"; view: GameEditorView }
  | { kind: "editorClosed" }
  | { kind: "level"; level: GameLevel; digest: number }
  | { kind: "playtest"; report: GamePlaytestReport; path: string }
  | { kind: "playtests"; reports: GamePlaytestReport[] }
  | { kind: "android"; path: string; bytes: number; packageName: string; avd: string; screen: string; selfTest: { frames: number; renderer: string; fps: number; path: string }; screenshot: string | null }
  | { kind: "tvos"; path: string; signed: boolean; device: string; udid: string; selfTest: { frames: number; renderer: string; fps: number; path: string }; screenshot: string | null }
  | { kind: "ios"; path: string; signed: boolean; device: string; udid: string; selfTest: { frames: number; renderer: string; fps: number; path: string }; screenshot: string | null }
  | { kind: "native"; path: string; bytes: number; signed: boolean; selfTest: { frames: number; renderer: string; fps: number; path: string } }
  | { kind: "performance"; path: string; sample: GamePerformanceSample; graph: string }
  | { kind: "release"; kit: GameReleaseKit }
  | { kind: "store"; kit: GameStoreKit }
  | { kind: "ports"; matrix: GamePortMatrix; built: { projectId: string; target: string; ok: boolean; message: string }[] }
  | { kind: "netplay"; report: GameNetplayReport; path: string }
  | { kind: "debugger"; view: GameDebuggerView }
  | { kind: "engineEditor"; view: GameEngineEditorView }
  | { kind: "engineEditorClosed" };

/** The fixed simulation step every target uses. */
export const GAME_FIXED_STEP_HZ = 60;
export const GAME_FIXED_STEP_SECONDS = 1 / GAME_FIXED_STEP_HZ;

/** FNV-1a over the UTF-8 bytes of a string, as an unsigned 32-bit integer. */
export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash >>> 0;
}

/** A stable project-relative path check used by the Host before touching a file. */
export function isSafeProjectPath(path: string): boolean {
  if (path.length === 0 || path.length > 1024 || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
