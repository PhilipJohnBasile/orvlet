// Episode evaluation of a small policy for FIX (row 3013, specs/weight-space-workspace-row3016.md, "FIX on a
// policy"). The policy is a tanh multilayer perceptron stored as tensors; the scene is a 1-D corridor with clipped walls. Plain
// deterministic TypeScript: seeded starts, argmax actions, no tools, no network, no gradient.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readWeightValue, weightDtypeBytes } from "@orvlet/shared/weight-space";
import { tensorRef, type LoadedWeightFile } from "./weightSpaceLoad.js";

export const policySceneSchema = z
  .object({
    kind: z.literal("mlp-corridor-1d"),
    layers: z.array(z.tuple([z.string().min(1), z.string().min(1)])).min(1).max(16),
    actions: z.tuple([z.string(), z.string(), z.string()]),
    episodes: z.object({ seed: z.number().int(), count: z.number().int().min(1).max(100_000), low: z.number(), high: z.number() }).strict(),
    maxSteps: z.number().int().min(1).max(10_000),
    target: z.number(),
    tolerance: z.number().positive(),
    step: z.number().positive(),
    wall: z.number().positive(),
  })
  .strict();
export type PolicyScene = z.infer<typeof policySceneSchema>;

export interface PolicyEpisode {
  start: number;
  success: boolean;
  steps: number;
  outcome: "reached" | "timeout";
  actions: string[];
}

export interface PolicyEvaluation {
  sceneSha256: string;
  episodes: number;
  successes: number;
  /** The first failing episode, as recorded for the agent (positions are rounded to 4 places). */
  firstFailure?: PolicyEpisode & { positions: number[] };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function readPolicyScene(path: string): Promise<{ scene: PolicyScene; sha256: string }> {
  const text = await readFile(path, "utf8");
  if (text.length > 64 * 1024) throw new Error("The scene file is larger than 64 KiB.");
  const parsed = policySceneSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`The scene file is not a valid corridor scene: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  return { scene: parsed.data, sha256: createHash("sha256").update(text).digest("hex") };
}

interface Layer {
  weight: Float64Array;
  bias: Float64Array;
  rows: number;
  columns: number;
}

function readLayers(loaded: LoadedWeightFile, scene: PolicyScene): Layer[] {
  const layers: Layer[] = [];
  let width = 1;
  for (const [weightName, biasName] of scene.layers) {
    const weight = tensorRef(loaded, weightName);
    const bias = tensorRef(loaded, biasName);
    if (weight.shape.length !== 2) throw new Error(`${weightName} must be a matrix.`);
    const [rows, columns] = [weight.shape[0] ?? 0, weight.shape[1] ?? 0];
    if (columns !== width) throw new Error(`${weightName} expects ${columns} inputs but the previous layer gives ${width}.`);
    if (bias.shape.length !== 1 || bias.shape[0] !== rows) throw new Error(`${biasName} must have ${rows} values.`);
    const read = (ref: typeof weight, count: number) => {
      const view = new DataView(ref.data.buffer, ref.data.byteOffset, ref.data.byteLength);
      const bytes = weightDtypeBytes(ref.dtype);
      return Float64Array.from({ length: count }, (_unused, index) => readWeightValue(view, index * bytes, ref.dtype));
    };
    layers.push({ weight: read(weight, rows * columns), bias: read(bias, rows), rows, columns });
    width = rows;
  }
  if (width !== 3) throw new Error("The last layer must give three action logits.");
  return layers;
}

function act(layers: readonly Layer[], observation: number): number {
  let values = [observation];
  layers.forEach((layer, layerIndex) => {
    const next = Array.from({ length: layer.rows }, () => 0);
    for (let row = 0; row < layer.rows; row += 1) {
      let sum = layer.bias[row] ?? 0;
      for (let column = 0; column < layer.columns; column += 1) sum += (layer.weight[row * layer.columns + column] ?? 0) * (values[column] ?? 0);
      next[row] = layerIndex === layers.length - 1 ? sum : Math.tanh(sum);
    }
    values = next;
  });
  let best = 0;
  values.forEach((value, index) => {
    if (value > (values[best] ?? -Infinity)) best = index;
  });
  return best;
}

/** Runs every episode of the scene against the policy in `loaded`. */
export function evaluatePolicy(loaded: LoadedWeightFile, scene: PolicyScene, sceneSha256: string): PolicyEvaluation {
  const layers = readLayers(loaded, scene);
  const random = mulberry32(scene.episodes.seed);
  let successes = 0;
  let firstFailure: PolicyEvaluation["firstFailure"];
  for (let index = 0; index < scene.episodes.count; index += 1) {
    const start = scene.episodes.low + random() * (scene.episodes.high - scene.episodes.low);
    let x = start;
    const positions = [Math.round(x * 1e4) / 1e4];
    const actions: string[] = [];
    let outcome: PolicyEpisode["outcome"] = "timeout";
    let steps = 0;
    for (; steps < scene.maxSteps; steps += 1) {
      if (Math.abs(x - scene.target) <= scene.tolerance) {
        outcome = "reached";
        break;
      }
      const choice = act(layers, x);
      actions.push(scene.actions[choice] ?? "?");
      // The position is clipped to the corridor, like the recorded episodes of the row's harness.
      x = Math.max(-scene.wall, Math.min(scene.wall, x + (choice - 1) * scene.step));
      positions.push(Math.round(x * 1e4) / 1e4);
    }
    if (outcome === "timeout" && Math.abs(x - scene.target) <= scene.tolerance) outcome = "reached";
    const success = outcome === "reached";
    if (success) successes += 1;
    else if (!firstFailure) firstFailure = { start, success, steps, outcome, actions: actions.slice(0, 20), positions: positions.slice(0, 21) };
  }
  return { sceneSha256, episodes: scene.episodes.count, successes, ...(firstFailure ? { firstFailure } : {}) };
}
