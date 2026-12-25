// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native-engine agent tools (specs/game-engine-mode.md, "Game tools for the agent", rows 2844,
// 2846): design and generate a bespoke engine for one game, build it with the Mac's own compiler,
// run its Metal self-test, check a level in its own format, profile it on this Mac and run the
// tuning loop. Every path stays inside the workspace the server serves.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { optimiseNativeEngine, profileNativeEngine, summarizeFrameTimes } from "./engineProfile.js";
import {
  buildNativeEngine,
  checkNativeLevel,
  describeNativeEngine,
  runNativeEngineSelfTest,
  scaffoldNativeEngine,
  type NativeEngineDesign,
  type NativeEngineKind,
  type NativeEngineLanguage,
} from "./nativeEngine.js";
import { realRoot, resolveInside, type GameToolsContext } from "./emulatorTools.js";
import { numberArg, textArg, type GameTool } from "./mcpStdioServer.js";
import { parsePortDesignTargets, portGameDesign, portMatrixMarkdown, PORT_DESIGN_TARGETS } from "./portDesign.js";
import { fitColourBudget, quantiseToProfile, verifyAssetLimits } from "./consoleAssets.js";
import { decodePngToRgba, encodeRgbaPng } from "../game-engine/gameEngineAssets.js";
import { hardwareProfile } from "@orvlet/shared/game-engine-mode";

const slug = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "game";

function reportText(report: Record<string, unknown>): string {
  const engine = report.engine as { title: string; language: string; kind: string; mode: string };
  const game = report.game as Record<string, unknown>;
  const render = report.render as Record<string, unknown>;
  const perf = report.perf as { frameMs: number[]; targetFps: number; memory: { footprintBytes: number } };
  const summary = summarizeFrameTimes(perf.frameMs, perf.targetFps);
  const capture = report.capture as { width: number; height: number; distinctColours: number; hash: number } | undefined;
  return [
    `${engine.title} (${engine.language}, ${engine.kind}, ${engine.mode}): ${String(report.frames)} frames played, game state ${String(game.state)}.`,
    `Render ${String(render.width)}x${String(render.height)}: ${String(render.drawCalls)} draw calls in the last frame${capture ? `; captured picture ${capture.width}x${capture.height} with ${capture.distinctColours} distinct colours (hash ${capture.hash})` : ""}.`,
    `Frame time over ${summary.frames} frames: mean ${summary.meanMs} ms, p50 ${summary.p50Ms}, p95 ${summary.p95Ms}, p99 ${summary.p99Ms}, worst ${summary.maxMs}; ${summary.overBudget} frame(s) over the ${summary.targetFps} fps budget. Memory footprint ${Math.round(perf.memory.footprintBytes / 1048576)} MiB.`,
  ].join("\n");
}

export function createEngineTools(context: GameToolsContext): { tools: GameTool[] } {
  const engineDir = async (args: Record<string, unknown>): Promise<string> => resolveInside(context, textArg(args, "dir"));
  const rel = async (path: string): Promise<string> => relative(await realRoot(context), path);

  const tools: GameTool[] = [
    {
      name: "engine_scaffold",
      description:
        "Design and write a bespoke native engine for one game — Swift for a 2D tile platformer, C++ for a 3D flight game — talking to Metal directly, no third-party engine. The design decides the modules, its own level format and the tuning; two different designs give two structurally different engines. Writes Sources/, starter assets, build.sh and .orvlet/game/engine-design.md into dir. Then call engine_build and engine_self_test.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Folder inside the project for the engine, e.g. \"native/ember-run\". Created if needed." },
          title: { type: "string" },
          summary: { type: "string", description: "What the player does, one sentence." },
          language: { type: "string", enum: ["swift", "cpp"] },
          kind: { type: "string", enum: ["tile-platformer-2d", "flight-3d"] },
          targetFps: { type: "integer" },
          features: { type: "array", items: { type: "string" }, description: "Swift: AUDIO, WALKERS, PARALLAX, GAMEPAD, DOUBLE_JUMP." },
          rationale: { type: "string", description: "Why this shape fits this game and what was considered instead." },
        },
        required: ["dir", "title", "summary", "language", "kind"],
      },
      async run(args) {
        const dirText = textArg(args, "dir");
        const parent = await resolveInside(context, dirname(dirText) === "." ? "." : dirname(dirText)).catch(() => context.root);
        const dir = join(parent, dirText.split("/").at(-1)!);
        const title = textArg(args, "title");
        const design: NativeEngineDesign = {
          title,
          summary: textArg(args, "summary"),
          language: textArg(args, "language") as NativeEngineLanguage,
          kind: textArg(args, "kind") as NativeEngineKind,
          binary: slug(title),
          targetFps: numberArg(args, "targetFps", 60, 15, 240),
          features: Array.isArray(args.features) ? args.features.map(String) : ["AUDIO", "WALKERS", "PARALLAX", "GAMEPAD", "DOUBLE_JUMP", "ML_STEERING"],
          tokens: {},
          rationale: typeof args.rationale === "string" && args.rationale.trim() ? args.rationale.trim() : "See engine-design.json.",
        };
        await mkdir(dir, { recursive: true });
        const written = await scaffoldNativeEngine(dir, design);
        return {
          text: `Wrote the ${design.language} engine for "${title}" into ${await rel(dir)}: ${written.files.length} files (${written.files.slice(0, 8).join(", ")}...). Design: ${await rel(written.designPath)}. Next: engine_build, then engine_self_test.`,
          structured: { dir: await rel(dir), files: written.files, binary: written.binary },
        };
      },
    },
    {
      name: "engine_build",
      description: "Compile a scaffolded engine with the Mac's compiler and run its asset pipeline (atlas pack, or mesh bake and field). Returns the binary path or the compiler errors.",
      inputSchema: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
      async run(args) {
        const dir = await engineDir(args);
        const built = await buildNativeEngine(dir);
        return { text: `Built ${await rel(built.binaryPath)}.${built.log ? `\n${built.log}` : ""}`, structured: { binary: await rel(built.binaryPath) } };
      },
    },
    {
      name: "engine_self_test",
      description: "Run the engine's own test: scripted input plays the game while real Metal frames render offscreen (or in a window with window=true). Reports frames played, the game state, draw calls, captured-picture colours and the raw frame-time summary. This — not a green compile — is the proof the game runs.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string" },
          frames: { type: "integer" },
          input: { type: "string", description: "Input track, e.g. \"right:0-600;jump:40-44\" (platformer) or \"right:20-50;boost:200-320\" (flight)." },
          level: { type: "string", description: "Level/field file inside the project; default is the engine's starter level." },
          window: { type: "boolean", description: "Present real frames in a window and measure present intervals." },
        },
        required: ["dir"],
      },
      async run(args) {
        const dir = await engineDir(args);
        const level = typeof args.level === "string" && args.level ? await resolveInside(context, args.level) : undefined;
        const { report, log } = await runNativeEngineSelfTest(dir, {
          frames: numberArg(args, "frames", 600, 1, 36_000),
          input: typeof args.input === "string" ? args.input : undefined,
          level,
          capture: true,
          window: args.window === true,
        });
        return { text: `${reportText(report)}${log ? `\n${log}` : ""}`, structured: { report } };
      },
    },
    {
      name: "engine_check_level",
      description: "Validate a level or field file with the engine's own loader (the exact code the game uses). Use after generating or editing a level, before playing it.",
      inputSchema: { type: "object", properties: { dir: { type: "string" }, level: { type: "string" } }, required: ["dir", "level"] },
      async run(args) {
        const dir = await engineDir(args);
        const level = await resolveInside(context, textArg(args, "level"));
        const check = await checkNativeLevel(dir, level);
        return { text: `The engine accepts ${await rel(level)}: ${JSON.stringify(check)}`, structured: { check } };
      },
    },
    {
      name: "engine_describe",
      description: "List a generated engine's design and source files with sizes — for comparing the structure of two engines.",
      inputSchema: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
      async run(args) {
        const dir = await engineDir(args);
        const { design, files } = await describeNativeEngine(dir);
        return {
          text: `${design.title}: ${design.language}, ${design.kind}, ${files.length} source files, ${files.reduce((sum, file) => sum + file.bytes, 0)} bytes.\n${files.map((file) => `${file.path} (${file.bytes})`).join("\n")}`,
          structured: { design, files },
        };
      },
    },
    {
      name: "engine_profile",
      description: "Profile the engine on this Mac: raw frame times with p50/p95/p99, simulate and GPU phases, memory footprint and hardware identity, a frame-time SVG graph and the full record under build/. window=true presents real frames and measures present intervals.",
      inputSchema: { type: "object", properties: { dir: { type: "string" }, frames: { type: "integer" }, window: { type: "boolean" } }, required: ["dir"] },
      async run(args) {
        const dir = await engineDir(args);
        const profile = await profileNativeEngine(dir, { frames: numberArg(args, "frames", 600, 30, 36_000), window: args.window === true });
        const s = profile.summary;
        return {
          text: `${profile.mode} profile: ${s.frames} frames, mean ${s.meanMs} ms, p50 ${s.p50Ms}, p95 ${s.p95Ms}, p99 ${s.p99Ms}, worst ${s.maxMs}; ${s.overBudget} over the ${s.targetFps} fps budget. GPU mean ${profile.gpu.meanMs} ms, simulate mean ${profile.simulate.meanMs} ms. Footprint ${Math.round(profile.memory.footprintBytes / 1048576)} MiB (peak ${Math.round(profile.memory.peakFootprintBytes / 1048576)}), Metal allocated ${Math.round(profile.memory.metalAllocatedBytes / 1048576)} MiB. Graph: ${await rel(profile.graphPath)}; record: ${await rel(profile.recordPath)}.`,
          structured: { profile: { ...profile, graphPath: await rel(profile.graphPath), recordPath: await rel(profile.recordPath) } },
        };
      },
    },
    {
      name: "engine_optimise",
      description: "Run the tuning loop for this game: measure, change one choice in the tuning file only (tile draw mode and physics broadphase, or draw mode, broadphase, culling and sphere detail), rebuild, measure again, and keep a change only when the mean frame time improves by more than 2%. Both measurements of every step are recorded under build/.",
      inputSchema: { type: "object", properties: { dir: { type: "string" }, frames: { type: "integer" } }, required: ["dir"] },
      async run(args) {
        const dir = await engineDir(args);
        const result = await optimiseNativeEngine(dir, { frames: numberArg(args, "frames", 600, 60, 7200) });
        const lines = result.steps.map((step) => `${step.choice}: ${step.from} -> ${step.to}, ${step.beforeMeanMs} ms -> ${step.afterMeanMs} ms (${step.kept ? "kept" : "reverted"})`);
        return {
          text: `Baseline mean ${result.baseline.meanMs} ms; final mean ${result.final.meanMs} ms.\n${lines.join("\n") || "No tuning step was tried."}\nRecord: ${await rel(result.recordPath)}.`,
          structured: { optimise: { ...result, recordPath: await rel(result.recordPath) } },
        };
      },
    },
    {
      name: "engine_port_design",
      description: "Port the run/jump/collect/beacon platformer design to chosen targets: macOS (Swift/Metal), Game Boy (SM83), GBA (C) and web (standalone canvas). Each has its own engine. Builds and runs only selected versions, then returns and writes the keeps/adapts matrix with actual receipts. Existing output is never overwritten.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "New folder inside an existing project directory, e.g. \"ember-ports\". Existing output refuses." },
          title: { type: "string" },
          summary: { type: "string" },
          targets: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: { type: "string", enum: [...PORT_DESIGN_TARGETS] }, description: "Selected targets; defaults to all four." },
        },
        required: ["dir", "title", "summary"],
      },
      async run(args) {
        const targets = parsePortDesignTargets(args.targets);
        const dir = await resolveInside(context, textArg(args, "dir"), "new");
        const matrix = await portGameDesign(dir, { title: textArg(args, "title"), summary: textArg(args, "summary") }, { cacheDir: context.cacheDir, env: context.env, targets });
        const lines = matrix.targets.map((target) => `${target.target} (${target.engine}): receipt ${JSON.stringify(target.receipt).slice(0, 160)}`);
        return {
          text: `Ported "${matrix.design.title}" to ${matrix.targets.length} targets in ${await rel(dir)}; matrix at ${await rel(join(dir, "matrix.md"))}.\n${lines.join("\n")}\n\n${portMatrixMarkdown(matrix)}`,
          structured: { matrix },
        };
      },
    },
    {
      name: "assets_quantise",
      description: "Quantise a PNG (for example local image-model art) to a console target's real limits — master palette, colours per tile, palette budget — write the result, and verify the actual pixels. Profiles: gameboy-dmg, nes, snes, genesis, c64.",
      inputSchema: {
        type: "object",
        properties: {
          image: { type: "string", description: "PNG inside the project." },
          profile: { type: "string" },
          out: { type: "string", description: "Output PNG (default: beside the input with the profile in the name)." },
        },
        required: ["image", "profile"],
      },
      async run(args) {
        const imagePath = await resolveInside(context, textArg(args, "image"));
        const profile = hardwareProfile(textArg(args, "profile"));
        const decoded = decodePngToRgba(await readFile(imagePath));
        const image = { width: decoded.width, height: decoded.height, data: Uint8Array.from(decoded.data) };
        quantiseToProfile(image, profile);
        fitColourBudget(image, profile);
        const check = verifyAssetLimits(image, profile);
        const outText = typeof args.out === "string" && args.out ? args.out : textArg(args, "image").replace(/\.png$/iu, `-${profile.id}.png`);
        const outPath = await resolveInside(context, outText, "new");
        await writeFile(outPath, encodeRgbaPng(image));
        return {
          text: check.ok
            ? `Wrote ${await rel(outPath)} for ${profile.label}: ${check.tiles} tiles, at most ${check.maxColoursPerTile} colours per tile, ${check.totalColours} colours in total. The pixel checker passes.`
            : `Wrote ${await rel(outPath)} but the pixel checker still refuses it: ${check.violations[0]?.message ?? "unknown"}`,
          images: [encodeRgbaPng(image)],
          structured: { check, out: await rel(outPath) },
        };
      },
    },
  ];
  return { tools };
}
