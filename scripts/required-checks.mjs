#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Change-aware selector of required checks (row 2196, specs/acceptance-pipeline.md): reads
// the diff against a base ref and prints which test tier, which models and which
// noise-floor file the change needs. Exits non-zero when a kernel change lacks the output
// gate (no noise-floor update in the diff and no --gate-evidence receipt).
//   node scripts/required-checks.mjs [--base <ref>] [--files a,b] [--gate-evidence <path>] [--json]

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ENGINE_PREFIX = "packages/desktop/native/orvlet-engine/";
const KERNEL_NAME = /(kernel|megakernel|matvec|matmul|decode|prefill)/i;
const DOCS_ONLY = /^(docs|specs)\/|\.md$/;

/** Model families named by engine paths, with their on-disk weights and noise-floor file. */
export const MODEL_FAMILIES = [
  { family: "flint", match: /flint/i, weights: "RecursiveSI--flint-int4" },
  { family: "qwen", match: /qwen/i, weights: "mlx-community--Qwen3.8-27B-4bit, mlx-community--Qwen3-8B-4bit" },
  { family: "deepseek", match: /deepseek/i, weights: "(not on disk)" },
  { family: "glm", match: /glm/i, weights: "(not on disk)" },
  { family: "nemotron", match: /nemotron/i, weights: "(not on disk)" },
  { family: "lfm", match: /lfm/i, weights: "(not on disk)" },
  { family: "gguf", match: /gguf|llama/i, weights: "Qwen3-1.7B-GGUF (gguf lane)" },
];

export function noiseFloorFile(family) {
  return `${ENGINE_PREFIX}bench/noise-floor/${family}.json`;
}

function familiesIn(paths) {
  const found = MODEL_FAMILIES.filter((entry) => paths.some((path) => entry.match.test(path)));
  return found.map((entry) => ({
    family: entry.family,
    weights: entry.weights,
    noiseFloorFile: noiseFloorFile(entry.family),
  }));
}

/** Classify a change set into the required tier, models and kernel files. */
export function classifyChangedFiles(paths) {
  const files = paths.filter(Boolean);
  const engineFiles = files.filter((path) => path.startsWith(ENGINE_PREFIX));
  const kernelFiles = engineFiles.filter(
    (path) =>
      path.startsWith(`${ENGINE_PREFIX}patches/`) ||
      (path.startsWith(`${ENGINE_PREFIX}Sources/`) && KERNEL_NAME.test(path)),
  );
  const codeFiles = files.filter((path) => !DOCS_ONLY.test(path));

  if (kernelFiles.length > 0) {
    const models = familiesIn(engineFiles);
    return {
      tier: 3,
      tierName: "kernel change: engine tests + real-weights output gate",
      kernelFiles,
      models: models.length > 0 ? models : familiesIn(MODEL_FAMILIES.map((entry) => entry.family)),
      checks: [
        "pnpm typecheck",
        "pnpm lint",
        "pnpm architecture:check",
        "pnpm check:english",
        "engine Swift tests (swift test in packages/desktop/native/orvlet-engine)",
        "output gate: per-model logit noise-floor comparison (row 2154) + qualification receipt",
      ],
    };
  }
  if (engineFiles.length > 0) {
    return {
      tier: 2,
      tierName: "engine host change: app gates + engine Swift tests",
      kernelFiles,
      models: familiesIn(engineFiles),
      checks: [
        "pnpm typecheck",
        "pnpm lint",
        "pnpm architecture:check",
        "pnpm check:english",
        "engine Swift tests (swift test in packages/desktop/native/orvlet-engine)",
      ],
    };
  }
  if (codeFiles.length > 0) {
    return {
      tier: 1,
      tierName: "app/package change: app gates + targeted tests",
      kernelFiles,
      models: [],
      checks: [
        "pnpm typecheck",
        "pnpm lint",
        "pnpm architecture:check",
        "pnpm check:english",
        "targeted behavior tests for the touched area",
      ],
    };
  }
  return {
    tier: 0,
    tierName: "docs/specs only: no test tier",
    kernelFiles,
    models: [],
    checks: [],
  };
}

/**
 * Whether a tier-3 change carries its output gate: the diff updates a required
 * noise-floor file, or a gate-evidence receipt path was given and exists.
 */
export function outputGateSatisfied(classification, changedPaths, gateEvidencePath) {
  if (classification.tier < 3) return true;
  if (gateEvidencePath && existsSync(gateEvidencePath)) return true;
  const floors = new Set(classification.models.map((model) => model.noiseFloorFile));
  return changedPaths.some((path) => floors.has(path));
}

export function formatReport(classification, { gateSatisfied }) {
  const lines = [`tier ${classification.tier} — ${classification.tierName}`];
  for (const check of classification.checks) lines.push(`check: ${check}`);
  for (const model of classification.models) {
    lines.push(`model: ${model.family} (weights: ${model.weights})`);
    lines.push(`noise-floor: ${model.noiseFloorFile}`);
  }
  for (const file of classification.kernelFiles) lines.push(`kernel: ${file}`);
  if (classification.tier === 3) {
    lines.push(
      gateSatisfied
        ? "output gate: satisfied (noise-floor update or gate evidence present)"
        : "output gate: MISSING — update the model's noise-floor file in this change or pass --gate-evidence <receipt>",
    );
  }
  return lines;
}

async function changedFilesFromGit(base) {
  const { stdout } = await execFileAsync("git", ["diff", "--name-only", `${base}...HEAD`], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function parseArgs(argv) {
  const options = { base: "main", json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--base") options.base = argv[++index];
    else if (arg === "--files") options.files = (argv[++index] ?? "").split(",").map((file) => file.trim());
    else if (arg === "--gate-evidence") options.gateEvidence = argv[++index];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const files = options.files ?? (await changedFilesFromGit(options.base));
  const classification = classifyChangedFiles(files);
  const gateSatisfied = outputGateSatisfied(classification, files, options.gateEvidence);
  if (options.json) {
    console.log(JSON.stringify({ files, ...classification, gateSatisfied }, null, 2));
  } else {
    for (const line of formatReport(classification, { gateSatisfied })) console.log(line);
  }
  return classification.tier === 3 && !gateSatisfied ? 1 : 0;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`required-checks: ${error.message}`);
    process.exitCode = 2;
  }
}
