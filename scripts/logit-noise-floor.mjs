#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Logit noise-floor gate for kernel changes (ledger row 2154,
// specs/engine-logit-noise-floor-row-2154.md). Dumps a model's prefill and decode log-probabilities
// on a fixed prompt set, measures the run-to-run noise floor, and gates an engine change at twice the
// floor (with a separate reorder gate). Local only: one engine process, loopback requests, JSON files.
//
//   node scripts/logit-noise-floor.mjs dump --model <dir> [--model <dir>...] --out <dump.json>
//   node scripts/logit-noise-floor.mjs measure --model <dir>... --out <a.json> --repeat-out <b.json> --floors <floors.json>
//   node scripts/logit-noise-floor.mjs floor --baseline <a.json> --candidate <b.json> --out <floors.json>
//   node scripts/logit-noise-floor.mjs compare --baseline <a.json> --candidate <b.json> --floors <f.json> [--reorder] [--out <report.json>]

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DUMP_SCHEMA,
  GATE_SCHEMA,
  PROMPT_SET,
  PROMPT_SET_ID,
  compareDumps,
  gateSummary,
  measureFloor,
  promptSetSha256,
  sha256Hex,
} from "./lib/logit-noise-floor.mjs";
import { startEngine } from "./lib/engine-process.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BINARY = join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine");

function usage(message) {
  if (message) console.error(message);
  console.error("usage: node scripts/logit-noise-floor.mjs <dump|measure|floor|compare> [options]");
  process.exit(2);
}

function parseArguments(argv) {
  const options = { models: [], reorder: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    switch (argument) {
      case "--model": options.models.push(argv[++index]); break;
      case "--out": options.out = argv[++index]; break;
      case "--repeat-out": options.repeatOut = argv[++index]; break;
      case "--floors": options.floors = argv[++index]; break;
      case "--baseline": options.baseline = argv[++index]; break;
      case "--candidate": options.candidate = argv[++index]; break;
      case "--binary": options.binary = argv[++index]; break;
      case "--context": options.context = Number(argv[++index]); break;
      case "--top": options.top = Number(argv[++index]); break;
      case "--decode-tokens": options.decodeTokens = Number(argv[++index]); break;
      case "--reorder": options.reorder = true; break;
      case "--report": options.out = argv[++index]; break;
      default: usage(`unknown argument ${argument}`);
    }
  }
  return options;
}

function readJson(path) {
  return JSON.parse(readFileSync(resolve(path), "utf8"));
}

function writeJson(path, value) {
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`);
}

function sysctl(name, fallback) {
  try {
    return execFileSync("sysctl", ["-n", name], { encoding: "utf8" }).trim() || fallback;
  } catch {
    return fallback;
  }
}

function machineFacts() {
  return {
    model: sysctl("hw.model", "unknown"),
    chip: sysctl("machdep.cpu.brand_string", "unknown"),
    memoryBytes: Number(execFileSync("sysctl", ["-n", "hw.memsize"], { encoding: "utf8" }).trim()),
    osVersion: process.getSystemVersion?.() ?? process.platform,
  };
}

function engineFacts(binary) {
  const identityPath = join(dirname(binary), "RUNTIME-IDENTITY.json");
  return {
    sha256: sha256Hex(readFileSync(binary)),
    sizeBytes: statSync(binary).size,
    identity: existsSync(identityPath) ? readJson(identityPath) : null,
  };
}

/** A model's identity: its config.json, the file names and the byte size the engine reports. */
function modelFiles(directory, sizeBytes) {
  const configPath = join(directory, "config.json");
  const configSha256 = existsSync(configPath) ? sha256Hex(readFileSync(configPath)) : null;
  const files = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const modelSha256 = sha256Hex(JSON.stringify({ configSha256, sizeBytes, files }));
  return { configSha256, modelSha256, files };
}

async function scoreModel({ binary, directory, options }) {
  const stateDirectory = mkdtempSync(join(tmpdir(), "orvlet-logit-floor-"));
  const engine = await startEngine({
    binary,
    libraryFolders: [{ id: "logit-floor", path: directory }],
    stateDirectory,
  });
  try {
    const listing = await engine.command("listModels", { refresh: true });
    const target = realpathSync(directory);
    const entry = listing.find((model) => model.path && realpathSync(model.path) === target);
    if (!entry) {
      throw new Error(`${directory} is not a model the engine lists (${listing.map((model) => model.name).join(", ") || "none"})`);
    }
    if (entry.format !== "mlx") throw new Error(`${entry.name} is ${entry.format}; prompt_logprobs scores MLX text models only`);
    await engine.command("load", { model: entry.id, contextTokens: options.context }, 300_000);
    const prefill = [];
    const decode = [];
    for (const prompt of PROMPT_SET) {
      const scored = await engine.post("/v1/completions", {
        model: entry.id,
        prompt: prompt.text,
        max_tokens: 1,
        temperature: 0,
        prompt_logprobs: options.top,
      });
      const positions = (scored.prompt_logprobs ?? []).map((position) =>
        position === null
          ? null
          : {
              token: position.token,
              bytes: position.bytes,
              logprob: position.logprob,
              top: (position.top_logprobs ?? []).map((alternative) => ({
                token: alternative.token,
                bytes: alternative.bytes,
                logprob: alternative.logprob,
              })),
            },
      );
      if (positions.length < 2) throw new Error(`${entry.name} returned ${positions.length} prompt positions for ${prompt.id}`);
      prefill.push({ prompt: prompt.id, positions });
      const generated = await engine.post("/v1/completions", {
        model: entry.id,
        prompt: prompt.text,
        max_tokens: options.decodeTokens,
        temperature: 0,
        logprobs: options.top,
        token_fingerprint: true,
      });
      const choice = generated.choices?.[0];
      const legacy = choice?.logprobs;
      if (!legacy?.tokens?.length) throw new Error(`${entry.name} returned no decode log-probabilities for ${prompt.id}`);
      decode.push({
        prompt: prompt.id,
        tokens: legacy.tokens,
        logprobs: legacy.token_logprobs,
        top: (legacy.top_logprobs ?? []).map((position) =>
          Object.entries(position ?? {})
            .map(([token, logprob]) => ({ token, logprob }))
            .sort((left, right) => left.token.localeCompare(right.token)),
        ),
        fingerprint: generated.orvlet_token_fingerprint?.sha256 ?? null,
        finishReason: choice.finish_reason ?? null,
      });
    }
    const files = modelFiles(directory, entry.sizeBytes);
    return {
      name: entry.name,
      id: entry.id,
      format: entry.format,
      quantization: entry.quantization ?? null,
      sizeBytes: entry.sizeBytes,
      ...files,
      prefill,
      decode,
    };
  } finally {
    await engine.stop();
  }
}

async function dumpModels(options) {
  if (options.models.length === 0) usage("dump needs at least one --model <directory>");
  if (!options.out) usage("dump needs --out <dump.json>");
  const binary = resolve(options.binary ?? DEFAULT_BINARY);
  if (!existsSync(binary)) usage(`engine binary not found: ${binary}`);
  const settings = {
    top: options.top ?? 20,
    decodeTokens: options.decodeTokens ?? 8,
    temperature: 0,
    contextTokens: options.context ?? 4096,
  };
  if (!Number.isInteger(settings.top) || settings.top < 0 || settings.top > 20) usage("--top must be an integer from 0 to 20");
  if (!Number.isInteger(settings.decodeTokens) || settings.decodeTokens < 1 || settings.decodeTokens > 64) usage("--decode-tokens must be an integer from 1 to 64");
  const models = [];
  for (const directory of options.models) {
    if (!existsSync(directory)) usage(`model directory not found: ${directory}`);
    console.error(`[logit-floor] dumping ${directory}`);
    models.push(await scoreModel({ binary, directory: resolve(directory), options: settings }));
  }
  const dump = {
    schema: DUMP_SCHEMA,
    createdAt: new Date().toISOString(),
    engine: engineFacts(binary),
    machine: machineFacts(),
    promptSet: { id: PROMPT_SET_ID, sha256: promptSetSha256() },
    settings,
    limits:
      "Top-20 log-probabilities per position from the engine's public /v1/completions receipts; not full-vocabulary logits.",
    models,
  };
  writeJson(options.out, dump);
  for (const model of models) {
    const positions = model.prefill.reduce((total, prompt) => total + prompt.positions.length - 1, 0);
    console.log(`dumped ${model.name}: ${positions} prefill positions, ${model.decode.length * settings.decodeTokens} decode positions`);
  }
  return dump;
}

function loadDump(path, label) {
  if (!path) usage(`${label} dump path is required`);
  const dump = readJson(path);
  if (dump.schema !== DUMP_SCHEMA) usage(`${path} is not a ${DUMP_SCHEMA}`);
  return dump;
}

function loadFloors(path) {
  if (!path) usage("--floors is required");
  return readJson(path);
}

function printReport(report) {
  console.log(`gate ${report.mode}: ${report.verdict}`);
  for (const model of report.models) {
    console.log(
      `  ${model.name}: ${model.verdict} floor=${model.floor} threshold=${model.threshold} maxDelta=${model.maxDelta} mean=${model.mean?.toFixed?.(9)} p99=${model.p99} comparisons=${model.comparisons}`,
    );
    for (const violation of (model.violations ?? []).slice(0, 10)) {
      console.log(`    ${violation.kind} ${violation.section}/${violation.prompt}@${violation.position}: ${violation.detail}`);
    }
    if (model.violationCount > (model.violations?.length ?? 0)) console.log(`    ... ${model.violationCount} violations in total`);
  }
  console.log(gateSummary(report));
}

const [command, ...rest] = process.argv.slice(2);
const options = parseArguments(rest);

if (command === "dump") {
  await dumpModels(options);
} else if (command === "measure") {
  if (!options.repeatOut || !options.floors) usage("measure needs --out, --repeat-out and --floors");
  const first = await dumpModels(options);
  const second = await dumpModels({ ...options, out: options.repeatOut });
  const floors = measureFloor({ runs: [first, second] });
  writeJson(options.floors, floors);
  console.log(`floor: ${floors.models.map((model) => `${model.name}=${model.floor}`).join(", ")} over ${floors.repeats} runs`);
  for (const problem of floors.problems) console.log(`warning: ${problem}`);
} else if (command === "floor") {
  if (!options.out) usage("floor needs --out <floors.json>");
  const baseline = loadDump(options.baseline, "baseline");
  const candidate = loadDump(options.candidate, "candidate");
  const floors = measureFloor({ runs: [baseline, candidate] });
  writeJson(options.out, floors);
  console.log(`floor: ${floors.models.map((model) => `${model.name}=${model.floor}`).join(", ")}`);
  for (const problem of floors.problems) console.log(`warning: ${problem}`);
} else if (command === "compare") {
  const baseline = loadDump(options.baseline, "baseline");
  const candidate = loadDump(options.candidate, "candidate");
  const floors = loadFloors(options.floors);
  const report = compareDumps({ baseline, candidate, floors, mode: options.reorder ? "reorder" : "change" });
  if (report.schema !== GATE_SCHEMA) usage("internal: wrong report schema");
  if (options.out) writeJson(options.out, report);
  printReport(report);
  process.exit(report.verdict === "pass" ? 0 : report.verdict === "fail" ? 1 : 2);
} else {
  usage(command ? `unknown command ${command}` : undefined);
}
