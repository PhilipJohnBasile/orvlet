#!/usr/bin/env node
// Row 2663 (specs/injected-delay-causal-check.md): randomized paired-block injected-delay causal check.
// Ideas from an earlier engine project's delay-study registration (MIT; NOTICE.md); no code copied.
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const T975 = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262 };

function seeded(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
export function shuffled(items, random) { const out = [...items]; for (let i = out.length - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; }
const median = (values) => { const s = [...values].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** arms: [{block, doseMs, decodeSeconds, ioP50Ms}], returns verdict per specs/injected-delay-causal-check.md. */
export function analyze(arms, { doses, tokens, readsPerToken }) {
  const low = Math.min(...doses); const high = Math.max(...doses);
  const blocks = [...new Set(arms.map((a) => a.block))].filter((b) => doses.every((d) => arms.some((a) => a.block === b && a.doseMs === d))).sort((a, b) => a - b);
  const byDose = doses.map((d) => median(arms.filter((a) => a.doseMs === d && blocks.includes(a.block)).map((a) => a.ioP50Ms)));
  const manipulationOk = blocks.length > 0 && byDose.every((value, i) => i === 0 || value > byDose[i - 1]);
  const diffs = blocks.map((b) => arms.find((a) => a.block === b && a.doseMs === high).decodeSeconds - arms.find((a) => a.block === b && a.doseMs === low).decodeSeconds);
  const n = diffs.length; const mean = diffs.reduce((s, v) => s + v, 0) / Math.max(1, n);
  const sd = n > 1 ? Math.sqrt(diffs.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : NaN;
  const half = n > 1 ? (T975[n - 1] ?? 1.96) * sd / Math.sqrt(n) : NaN;
  const ci = [mean - half, mean + half];
  const expectedAdded = tokens * readsPerToken * (high - low) / 1000;
  let verdict = "INCONCLUSIVE";
  if (manipulationOk && n >= 3 && diffs.every((d) => d > 0) && ci[0] > 0) verdict = "CONFIRMED";
  else if (manipulationOk && n >= 3 && ci[1] < 0.1 * expectedAdded) verdict = "REFUTED";
  return { validBlocks: n, manipulationMedianIoP50Ms: byDose, manipulationStrictlyIncreasing: manipulationOk, pairedDiffsSeconds: diffs,
    median: n ? median(diffs) : NaN, mean, ci95Mean: ci, min: Math.min(...diffs), max: Math.max(...diffs), expectedAddedSeconds: expectedAdded, verdict };
}

function pickShard(pack) {
  const files = readdirSync(pack).filter((n) => n.endsWith(".safetensors")).sort();
  if (!files.length) throw new Error(`No .safetensors in ${pack}`);
  return join(pack, files[files.length >> 1]);
}

function runBuiltInArm({ pack, doseMs, tokens, readsPerToken, blockMB }) {
  const file = pickShard(pack); const fd = openSync(file, "r");
  const blockBytes = Math.round(blockMB * 1048576); const buffer = Buffer.alloc(blockBytes);
  const fileSize = fstatSync(fd).size; const slots = Math.max(1, Math.floor(fileSize / blockBytes) - 1);
  const sleeper = new Int32Array(new SharedArrayBuffer(4)); const ioMs = []; let stall = 0;
  const start = process.hrtime.bigint(); let sink = 0;
  for (let token = 0; token < tokens; token += 1) {
    for (let read = 0; read < readsPerToken; read += 1) {
      const offset = ((token * readsPerToken + read) * 2654435761 % slots) * blockBytes;
      const t0 = process.hrtime.bigint();
      readSync(fd, buffer, 0, blockBytes, offset);
      if (doseMs > 0) Atomics.wait(sleeper, 0, 0, doseMs);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6; ioMs.push(ms); stall += ms / 1000;
    }
    for (let i = 0; i < 200000; i += 1) sink = (sink + i * 31) | 0; // fixed compute step
  }
  closeSync(fd);
  return { decodeSeconds: Number(process.hrtime.bigint() - start) / 1e9, stallSeconds: stall, ioP50Ms: median(ioMs), sink };
}

function argValue(args, name, fallback) { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; }

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opts = { pack: resolve(argValue(args, "--pack", ".")), tokens: Number(argValue(args, "--tokens", 24)), readsPerToken: Number(argValue(args, "--reads-per-token", 8)), blockMB: Number(argValue(args, "--block-mb", 4)) };
  const existing = argValue(args, "--report", undefined);
  if (existing) {
    // A real engine arm (or another harness) wrote the arms; apply the rule registered above
    // without spawning anything, so the conclusion is the same one this file documents.
    const report = JSON.parse(readFileSync(resolve(existing), "utf8"));
    const analysis = analyze(report.arms, report.design);
    const result = { ...report, analysis };
    const out = argValue(args, "--out", undefined);
    if (out) writeFileSync(out, JSON.stringify(result, null, 1));
    console.log(`${analysis.verdict}: median +${Number.isFinite(analysis.median) ? analysis.median.toFixed(2) : "n/a"} s, mean CI [${analysis.ci95Mean.map((v) => (Number.isFinite(v) ? v.toFixed(2) : "n/a")).join(", ")}] s over ${analysis.validBlocks} blocks`);
    process.exit(analysis.verdict === "INCONCLUSIVE" ? 3 : 0);
  }
  if (args[0] === "--arm") { console.log(JSON.stringify(runBuiltInArm({ ...opts, doseMs: Number(argValue(args, "--dose-ms", 0)) }))); process.exit(0); }
  const doses = argValue(args, "--doses-ms", "0,4,10,16").split(",").map(Number);
  const blocks = Number(argValue(args, "--blocks", 5)); const random = seeded(Number(argValue(args, "--seed", 1)));
  const armCommand = argValue(args, "--arm-command", undefined);
  const arms = [];
  for (let block = 1; block <= blocks; block += 1) for (const doseMs of shuffled(doses, random)) {
    const env = { ...process.env, ORVLET_INJECTED_READ_DELAY_US: String(doseMs * 1000) };
    const run = armCommand ? spawnSync(armCommand, { shell: true, env, encoding: "utf8" })
      : spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--arm", "--pack", opts.pack, "--dose-ms", String(doseMs), "--tokens", String(opts.tokens), "--reads-per-token", String(opts.readsPerToken), "--block-mb", String(opts.blockMB)], { env, encoding: "utf8" });
    if (run.status !== 0) { console.error(run.stderr); process.exit(2); }
    arms.push({ block, doseMs, order: arms.length, ...JSON.parse(run.stdout.trim().split("\n").pop()) });
    console.error(`block ${block} dose ${doseMs} ms -> ${arms.at(-1).decodeSeconds.toFixed(2)} s`);
  }
  const report = { design: { doses, blocks, seed: Number(argValue(args, "--seed", 1)), ...opts, arm: armCommand ?? "built-in read-loop stand-in" }, arms, analysis: analyze(arms, { doses, tokens: opts.tokens, readsPerToken: opts.readsPerToken }) };
  const out = argValue(args, "--out", undefined); if (out) writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(args.includes("--json") ? JSON.stringify(report, null, 1) : `${report.analysis.verdict}: median +${report.analysis.median.toFixed(2)} s, mean CI [${report.analysis.ci95Mean.map((v) => v.toFixed(2)).join(", ")}] s over ${report.analysis.validBlocks} blocks`);
}
