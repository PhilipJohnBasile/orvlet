#!/usr/bin/env node
// Row 2657 (specs/expert-read-bandwidth.md): cold random-read bandwidth of a model's expert shards at the
// engine's block size and thread count, with the page cache bypassed, plus a verdict on whether a
// prefill turn is disk-bound or compute-bound.
//   node scripts/measure-expert-read-bandwidth.mjs <model-dir-or-file> [--block-mb 19] [--reads 64]
//        [--threads 8] [--shards 3] [--turn-miss-gb 285] [--turn-seconds 821] [--json]
// Origin: an earlier engine project's prefill I/O study and iobench.c (MIT; notice in NOTICE.md).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Classifies a turn from its miss volume, its wall time and the measured cold bandwidth. */
export function classifyTurn({ missGB, turnSeconds, gbPerSecond }) {
  if (!(gbPerSecond > 0) || !(turnSeconds > 0) || !(missGB >= 0)) throw new RangeError("missGB, turnSeconds and gbPerSecond must be positive numbers");
  const diskSeconds = missGB / gbPerSecond;
  const share = diskSeconds / turnSeconds;
  const verdict = share >= 0.5 ? "disk-bound" : share >= 0.2 ? "mixed" : "compute-bound";
  return { diskSeconds, diskShare: share, verdict, impliedGBPerSecond: missGB / turnSeconds };
}

function parse(argv) {
  const options = { blockMB: 19, reads: 64, threads: 8, shards: 3, json: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => { const value = argv[++index]; if (value === undefined) throw new Error(`${arg} needs a value`); return value; };
    if (arg === "--block-mb") options.blockMB = Number(take());
    else if (arg === "--reads") options.reads = Number(take());
    else if (arg === "--threads") options.threads = Number(take());
    else if (arg === "--shards") options.shards = Number(take());
    else if (arg === "--turn-miss-gb") options.turnMissGB = Number(take());
    else if (arg === "--turn-seconds") options.turnSeconds = Number(take());
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error("Usage: measure-expert-read-bandwidth.mjs <model-dir-or-file> [options]");
  return { target: resolve(positional[0]), options };
}

function shardsOf(target, count) {
  if (statSync(target).isFile()) return [target];
  return readdirSync(target)
    .filter((name) => name.endsWith(".safetensors") || name.endsWith(".gguf"))
    .map((name) => join(target, name))
    .sort((a, b) => statSync(b).size - statSync(a).size)
    .slice(0, count);
}

export function measure(target, options) {
  const here = dirname(fileURLToPath(import.meta.url));
  const work = mkdtempSync(join(tmpdir(), "orvlet-readbench-"));
  try {
    const binary = join(work, "expert-read-bench");
    execFileSync("cc", ["-O2", "-o", binary, join(here, "native/expert-read-bench.c"), "-lpthread"], { stdio: "pipe" });
    const files = shardsOf(target, options.shards);
    if (files.length === 0) throw new Error(`No .safetensors or .gguf shard found in ${target}`);
    const results = files.map((file) => JSON.parse(execFileSync(binary, [file, String(Math.round(options.blockMB * 1024 * 1024)), String(options.reads), String(options.threads)], { encoding: "utf8" })));
    const rates = results.map((entry) => entry.gbPerSecond).sort((a, b) => a - b);
    return { results, medianGBPerSecond: rates[Math.floor(rates.length / 2)] };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { target, options } = parse(process.argv.slice(2));
  const report = measure(target, options);
  if (options.turnMissGB !== undefined && options.turnSeconds !== undefined) {
    report.turn = { missGB: options.turnMissGB, turnSeconds: options.turnSeconds, ...classifyTurn({ missGB: options.turnMissGB, turnSeconds: options.turnSeconds, gbPerSecond: report.medianGBPerSecond }) };
  }
  if (options.json) console.log(JSON.stringify(report, null, 1));
  else {
    for (const entry of report.results) console.log(`${entry.file}: cold ${entry.gbPerSecond} GB/s (${entry.msPerBlock} ms per ${entry.blockBytes / 1048576} MB block, ${entry.threads} threads)`);
    console.log(`median cold bandwidth: ${report.medianGBPerSecond} GB/s`);
    if (report.turn) console.log(`turn of ${report.turn.missGB} GB misses in ${report.turn.turnSeconds} s: disk would take ${report.turn.diskSeconds.toFixed(1)} s (${(report.turn.diskShare * 100).toFixed(0)}% of the turn) -> ${report.turn.verdict}`);
  }
}
