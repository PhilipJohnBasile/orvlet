// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Apple Silicon performance for a generated engine (specs/game-engine-mode.md, "Game tools for the
// agent", row 2846): summarise the engine's own raw frame samples (never a single average), draw
// the frame-time graph, and run the tuning loop — change only the tuning file, rebuild, measure
// again, keep the change only when the measured frame time improves. Both measurements are kept.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildNativeEngine, runNativeEngineSelfTest, type NativeEngineDesign } from "./nativeEngine.js";

export interface FrameTimeSummary {
  frames: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Frames slower than the target frame budget. */
  overBudget: number;
  targetFps: number;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
}

/** Percentiles over the engine's raw per-frame samples, exactly as its profiler reported them. */
export function summarizeFrameTimes(frameMs: readonly number[], targetFps: number): FrameTimeSummary {
  const sorted = [...frameMs].sort((a, b) => a - b);
  const budget = 1000 / targetFps;
  const mean = frameMs.length ? frameMs.reduce((sum, value) => sum + value, 0) / frameMs.length : 0;
  return {
    frames: frameMs.length,
    meanMs: round3(mean),
    p50Ms: round3(percentile(sorted, 0.5)),
    p95Ms: round3(percentile(sorted, 0.95)),
    p99Ms: round3(percentile(sorted, 0.99)),
    maxMs: round3(sorted.at(-1) ?? 0),
    overBudget: frameMs.filter((value) => value > budget).length,
    targetFps,
  };
}

/** A frame-time graph as SVG: one point per measured frame (downsampled by min/max pairs past 1200). */
export function frameTimeGraphSvg(frameMs: readonly number[], targetFps: number, title: string): string {
  const width = 720;
  const height = 220;
  const budget = 1000 / targetFps;
  const peak = Math.max(budget * 1.5, ...frameMs);
  const step = frameMs.length > 1200 ? Math.ceil(frameMs.length / 1200) : 1;
  const points: string[] = [];
  for (let i = 0; i < frameMs.length; i += step) {
    const slice = frameMs.slice(i, i + step);
    const value = step === 1 ? slice[0]! : Math.max(...slice);
    const x = (i / Math.max(1, frameMs.length - 1)) * (width - 8) + 4;
    const y = height - 24 - (Math.min(value, peak) / peak) * (height - 48);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const budgetY = height - 24 - (budget / peak) * (height - 48);
  const escape = title.replace(/[<>&"]/gu, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="${width}" height="${height}" fill="#101418"/>
<text x="8" y="16" fill="#d8dde3" font-family="monospace" font-size="12">${escape}: frame time per frame (ms), budget ${budget.toFixed(2)} ms at ${targetFps} fps</text>
<line x1="4" y1="${budgetY.toFixed(1)}" x2="${width - 4}" y2="${budgetY.toFixed(1)}" stroke="#e0655a" stroke-width="1"/>
<polyline fill="none" stroke="#7fd08c" stroke-width="1" points="${points.join(" ")}"/>
<text x="8" y="${height - 6}" fill="#8b949e" font-family="monospace" font-size="10">${frameMs.length} frames, peak scale ${peak.toFixed(2)} ms</text>
</svg>
`;
}

export interface EngineProfile {
  mode: "headless" | "window";
  summary: FrameTimeSummary;
  simulate: FrameTimeSummary;
  gpu: FrameTimeSummary;
  memory: { footprintBytes: number; peakFootprintBytes: number; metalAllocatedBytes: number };
  hardware: Record<string, unknown>;
  presentInterval?: FrameTimeSummary;
  displayHz?: number;
  graphPath: string;
  recordPath: string;
}

interface EnginePerfReport {
  targetFps: number;
  frameMs: number[];
  simulateMs: number[];
  gpuMs: number[];
  memory: EngineProfile["memory"];
  hardware: Record<string, unknown>;
  presentIntervalMs?: number[];
  displayHz?: number;
}

/** Runs the engine, summarises its raw samples and writes the graph + full record next to the build. */
export async function profileNativeEngine(dir: string, options: { frames?: number; window?: boolean; input?: string; stamp?: string } = {}): Promise<EngineProfile> {
  const { report } = await runNativeEngineSelfTest(dir, { frames: options.frames ?? 600, window: options.window, input: options.input });
  const perf = report.perf as EnginePerfReport;
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/gu, "-");
  const graphPath = join(dir, "build", `frame-times-${stamp}.svg`);
  const recordPath = join(dir, "build", `perf-${stamp}.json`);
  const engine = report.engine as { title?: string };
  await writeFile(graphPath, frameTimeGraphSvg(perf.frameMs, perf.targetFps, engine.title ?? "engine"), "utf8");
  const profile: EngineProfile = {
    mode: options.window ? "window" : "headless",
    summary: summarizeFrameTimes(perf.frameMs, perf.targetFps),
    simulate: summarizeFrameTimes(perf.simulateMs, perf.targetFps),
    gpu: summarizeFrameTimes(perf.gpuMs, perf.targetFps),
    memory: perf.memory,
    hardware: perf.hardware,
    ...(perf.presentIntervalMs ? { presentInterval: summarizeFrameTimes(perf.presentIntervalMs, perf.targetFps) } : {}),
    ...(perf.displayHz ? { displayHz: perf.displayHz } : {}),
    graphPath,
    recordPath,
  };
  await writeFile(recordPath, `${JSON.stringify({ profile, perf }, null, 2)}\n`, "utf8");
  return profile;
}

interface TuningChoice {
  /** What the report calls it ("tileDraw", "drawMode", ...). */
  name: string;
  file: string;
  /** Candidate values in the order the loop tries them. */
  candidates: string[];
  read: (text: string) => string;
  write: (text: string, value: string) => string;
}

function tuningChoices(design: NativeEngineDesign): TuningChoice[] {
  if (design.language === "swift") {
    const swiftChoice = (name: string, variable: string, candidates: string[]): TuningChoice => ({
      name,
      file: "Sources/Tuning.swift",
      candidates,
      read: (text) => new RegExp(`${variable}[^=]*=\\s*\\.(\\w+)`, "u").exec(text)?.[1] ?? "",
      write: (text, value) => text.replace(new RegExp(`(${variable}[^=]*=\\s*)\\.\\w+`, "u"), `$1.${value}`),
    });
    return [
      swiftChoice("tileDraw", "tileDraw", ["instancedCulled", "instanced", "perTile"]),
      swiftChoice("physicsBroadphase", "physicsBroadphase", ["localCells", "allTiles"]),
    ];
  }
  const cppChoice = (name: string, variable: string, type: string, candidates: string[]): TuningChoice => ({
    name,
    file: "Sources/tuning.hpp",
    candidates,
    read: (text) => new RegExp(`${variable}\\s*=\\s*${type}::(\\w+)`, "u").exec(text)?.[1] ?? "",
    write: (text, value) => text
      .replace(new RegExp(`(${variable}\\s*=\\s*${type}::)\\w+`, "u"), `$1${value}`)
      .replace(new RegExp(`(${variable}Name\\s*=\\s*")\\w+(")`, "u"), `$1${value}$2`),
  });
  return [
    cppChoice("drawMode", "drawMode", "DrawMode", ["Instanced", "PerObject"]),
    cppChoice("broadphase", "broadphase", "Broadphase", ["SweepAndPrune", "BruteForce"]),
    cppChoice("culling", "culling", "Culling", ["Frustum", "None"]),
    cppChoice("sphereLod", "sphereLod", "SphereLod", ["Distance", "Single"]),
  ];
}

export interface OptimiseStep {
  choice: string;
  from: string;
  to: string;
  beforeMeanMs: number;
  afterMeanMs: number;
  kept: boolean;
}

export interface OptimiseResult {
  baseline: FrameTimeSummary;
  steps: OptimiseStep[];
  final: FrameTimeSummary;
  recordPath: string;
}

/**
 * The optimisation loop: measure, change one tuning choice in the tuning file only, rebuild,
 * measure again, and keep the change only when the mean frame time improves beyond noise (2%).
 * The record keeps both sides of every step.
 */
export async function optimiseNativeEngine(dir: string, options: { frames?: number; stamp?: string } = {}): Promise<OptimiseResult> {
  const design = JSON.parse(await readFile(join(dir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const frames = options.frames ?? 600;
  const measure = async (): Promise<FrameTimeSummary> => (await profileNativeEngine(dir, { frames, stamp: `${Date.now()}` })).summary;
  const baseline = await measure();
  let current = baseline;
  const steps: OptimiseStep[] = [];
  for (const choice of tuningChoices(design)) {
    const path = join(dir, ...choice.file.split("/"));
    const original = await readFile(path, "utf8");
    const from = choice.read(original);
    for (const candidate of choice.candidates) {
      if (candidate === from) continue;
      await writeFile(path, choice.write(original, candidate), "utf8");
      await buildNativeEngine(dir);
      const after = await measure();
      const kept = after.meanMs < current.meanMs * 0.98;
      steps.push({ choice: choice.name, from, to: candidate, beforeMeanMs: current.meanMs, afterMeanMs: after.meanMs, kept });
      if (kept) {
        current = after;
        break;
      }
      await writeFile(path, original, "utf8");
      await buildNativeEngine(dir);
    }
  }
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/gu, "-");
  const recordPath = join(dir, "build", `optimise-${stamp}.json`);
  const result: OptimiseResult = { baseline, steps, final: current, recordPath };
  await writeFile(recordPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}
