#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Lane w112 audit helper: ask the engine how it classifies the local checkpoints that rows 2533,
// 2540, 2548 and 2549 depend on. No model is loaded and nothing is downloaded.
//
//   node scripts/w112-audit-model-formats.mjs --binary <engine> --models-root <dir> --out <json>

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startEngine } from "./lib/engine-process.mjs";

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? resolve(process.argv[index + 1]) : fallback;
};
const binary = argument("binary");
const modelsRoot = argument("models-root");
const out = argument("out", join(tmpdir(), "w112-model-formats.json"));
if (!binary || !modelsRoot) {
  console.error("usage: node scripts/w112-audit-model-formats.mjs --binary <engine> --models-root <dir> --out <json>");
  process.exit(2);
}

const wanted = [
  "meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
  "nvidia--NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4",
  "ModelOpt-bf16--NVIDIA-Nemotron-3.5-Lightning-30B-A3B",
  "nvidia--NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4",
  "Example-Lab/prism-ml--Ternary-Bonsai-2-27B-mlx-2bit",
  "deepseek-ai--DeepSeek-V4.1-Flash-1017",
];
const state = mkdtempSync(join(tmpdir(), "orvlet-w112-audit-"));
const receipt = { object: "orvlet.w112-model-formats", generatedAt: new Date().toISOString(), engineBinary: binary, modelsRoot, entries: {} };
const engine = await startEngine({ binary, libraryFolders: [{ id: "w112-audit", path: modelsRoot }], stateDirectory: state });
try {
  const models = await engine.command("listModels", { refresh: true }, 900_000);
  for (const relative of wanted) {
    const target = realpathSync(join(modelsRoot, relative));
    const entry = models.find((candidate) => candidate.path && realpathSync(candidate.path) === target);
    receipt.entries[relative] = entry
      ? {
          id: entry.id,
          format: entry.format,
          kind: entry.kind,
          readiness: entry.readiness,
          sizeBytes: entry.sizeBytes ?? null,
          quantization: entry.quantization ?? null,
        }
      : null;
  }
} catch (error) {
  receipt.error = String(error?.message ?? error);
} finally {
  await engine.stop();
}
writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify({ out, entries: Object.keys(receipt.entries).length, error: receipt.error ?? null }));
process.exit(receipt.error ? 1 : 0);
