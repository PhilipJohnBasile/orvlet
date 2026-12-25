#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): deterministic, re-runnable frontier benchmark
// aggregator. Ingests ONLY genuine committed same-Mac receipts on disk plus optional `--frontier-dir`
// outputs from `scripts/frontier-bench-row2926.mjs`. Zero fabricated numbers.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REQUIRED_COMPETITOR_ENGINES,
  engineDisplayName,
  isOrvletVariant,
  normalizeEngineId,
  renderFrontierSvg,
  round1,
  round3,
  sanitizeSnapshotForPublic,
  standing,
  validateSnapshot,
} from "./lib/speed-quality-frontier-core.mjs";
import { collectCommittedFamilySpecs } from "./lib/speed-quality-frontier-receipts.mjs";

const MACHINE = "Apple M5 Max";
const METRIC =
  "decode tokens per second on this Mac against local quality score (20-item local quality suite when run; speed-only same-Mac receipts carry quality=null until scored)";

const DEFAULT_UNMEASURED_REASONS = {
  "mlx-lm": "not yet run on this checkpoint in the frontier harness",
  "llama.cpp": "not yet run on this checkpoint in the frontier harness",
  "lm-studio": "not yet measured in an isolated LM Studio profile",
  ollama: "not yet run on this checkpoint in the frontier harness",
  splash: "Splash has not yet been measured on this Mac for this family",
  kapitsa: "no Kapitsa build is installed on this Mac",
  mtplx: "MTPLX targets checkpoints with multi-token prediction heads and has not been run on this family",
  omlx: "oMLX has not yet been run on this checkpoint in the frontier harness",
};

/** A raw server log names local ports and paths; the app and the website only need to know what happened. */
function plainReason(reason) {
  if (reason.startsWith("timed out waiting for ")) return "the local server health check timed out before measurement";
  if (/https?:\/\/|(?:^|[\s=I])\/(?:opt|usr|private|tmp|Users|Volumes)\//u.test(reason)) return "the engine did not start on this Mac";
  return reason;
}

function completeNotMeasured(points, overrides = {}) {
  const measured = new Set(points.map((p) => normalizeEngineId(p.engine)));
  const out = [];
  for (const [engine, reason] of Object.entries(overrides)) {
    const id = normalizeEngineId(engine);
    if (!measured.has(id)) out.push({ engine: id, reason: plainReason(String(reason)) });
  }
  const seen = new Set(out.map((e) => e.engine));
  for (const competitor of REQUIRED_COMPETITOR_ENGINES) {
    if (!measured.has(competitor) && !seen.has(competitor)) {
      out.push({ engine: competitor, reason: DEFAULT_UNMEASURED_REASONS[competitor] });
    }
  }
  return out;
}

function buildPlan(result, notMeasured, specificNote) {
  if (result.onOrBeyond) return null;
  const missingNames = notMeasured
    .filter((entry) => REQUIRED_COMPETITOR_ENGINES.includes(entry.engine))
    .map((entry) => engineDisplayName(entry.engine));
  const missingPart = missingNames.length > 0 ? ` Measure remaining engines (${missingNames.join(", ")}) where supported.` : "";
  const qualityPart =
    result.qualityMeasuredCount === 0
      ? " Run the 20-item quality suite alongside decode/prefill timing via scripts/frontier-bench-row2926.mjs."
      : "";
  return `${specificNote}${qualityPart}${missingPart}`.trim();
}

function assembleFamily({ family, displayName, checkpoint, measuredAt, points, notMeasuredOverrides, specificPlan, rerunHint }) {
  const deduped = [];
  const seen = new Set();
  for (const point of points) {
    if (!point || !Number.isFinite(point.decodeTps) || point.decodeTps <= 0) continue;
    const engine = normalizeEngineId(point.engine);
    if (seen.has(engine)) continue;
    seen.add(engine);
    deduped.push({
      engine,
      decodeTps: round1(point.decodeTps),
      prefillTps: point.prefillTps && Number.isFinite(point.prefillTps) && point.prefillTps > 0 ? Math.round(point.prefillTps) : null,
      quality: typeof point.quality === "number" && Number.isFinite(point.quality) ? round3(point.quality) : null,
      qualityMetric: point.qualityMetric ?? null,
      parityNote: point.parityNote ?? null,
      sourceKind: point.sourceKind,
      receiptPath: point.receiptPath,
    });
  }
  deduped.sort((a, b) => b.decodeTps - a.decodeTps || a.engine.localeCompare(b.engine));
  const evalResult = standing(
    deduped.filter((p) => isOrvletVariant(p.engine)),
    deduped.filter((p) => !isOrvletVariant(p.engine)),
  );
  const notMeasured = completeNotMeasured(deduped, notMeasuredOverrides);
  return {
    family,
    displayName,
    checkpoint,
    measuredAt,
    machine: MACHINE,
    points: deduped,
    notMeasured,
    frontier: evalResult.frontier,
    status: evalResult.status,
    onOrBeyond: evalResult.onOrBeyond,
    qualityMeasuredCount: evalResult.qualityMeasuredCount,
    gap: evalResult.gap,
    plan: buildPlan(evalResult, notMeasured, specificPlan),
    rerunCommand: rerunHint,
  };
}

/** Collect all committed same-Mac receipts and optional live frontier-bench outputs. */
export function aggregateCommittedReceipts(root, options = {}) {
  const families = collectCommittedFamilySpecs(root).map(assembleFamily);

  if (options.frontierDir && existsSync(options.frontierDir)) {
    const plans = options.plans ?? {};
    const byFamily = new Map(families.map((f, idx) => [f.family, idx]));
    for (const file of readdirSync(options.frontierDir).filter((f) => f.endsWith(".json")).sort()) {
      const fullPath = join(options.frontierDir, file);
      const data = JSON.parse(readFileSync(fullPath, "utf8"));
      if (data.row !== 2926 || !data.engines) continue;
      const relReceipt = relative(root, fullPath);
      const measuredPoints = Object.values(data.engines)
        .filter((e) => e.status === "measured" && e.decodeTps > 0)
        .map((e) => ({
          engine: normalizeEngineId(e.engine),
          decodeTps: e.decodeTps,
          prefillTps: e.prefillTps ?? null,
          quality: typeof e.quality === "number" ? e.quality : null,
          qualityMetric: typeof e.quality === "number" ? `${data.suite?.items ?? 20}-item local quality suite` : null,
          parityNote: e.note ?? null,
          sourceKind: "frontier-bench-2926",
          receiptPath: relReceipt,
        }));
      const notMeasuredOverrides = {};
      for (const entry of Object.values(data.engines)) {
        if (entry.status !== "measured") {
          notMeasuredOverrides[normalizeEngineId(entry.engine)] = entry.reason ?? entry.status;
        }
      }
      const nextFamily = assembleFamily({
        family: data.family,
        displayName: data.displayName ?? data.family,
        checkpoint: data.checkpoint ?? (data.mlx ? data.mlx.split("/").pop() : data.family),
        measuredAt: data.generatedAt ?? "",
        points: measuredPoints,
        notMeasuredOverrides,
        specificPlan: plans[data.family] ?? "Optimize Orvlet variant against the dominating competitor and re-verify on the 20-item quality suite.",
        rerunHint: `node scripts/frontier-bench-row2926.mjs --family ${data.family} --mlx <mlx-dir> --engine-binary <orvlet-engine>`,
      });
      if (byFamily.has(nextFamily.family)) families[byFamily.get(nextFamily.family)] = nextFamily;
      else {
        byFamily.set(nextFamily.family, families.length);
        families.push(nextFamily);
      }
    }
  }

  const latestMeasuredAt = families.map((f) => f.measuredAt).filter(Boolean).sort().at(-1) ?? "";
  const snapshot = {
    row: 2926,
    generatedAt: options.timestamp ?? latestMeasuredAt,
    machine: MACHINE,
    suiteItems: 20,
    metric: METRIC,
    requiredCompetitors: [...REQUIRED_COMPETITOR_ENGINES],
    families,
  };
  const check = validateSnapshot(snapshot);
  if (!check.ok) throw new Error(`Frontier snapshot validation failed:\n - ${check.errors.join("\n - ")}`);
  return snapshot;
}

/** Compact, deterministic, line-bounded JSON formatting (one line per point/notMeasured record). */
export function formatCompactFrontierJson(snapshot) {
  const topFields = Object.entries(snapshot).filter(([key]) => key !== "families");
  const lines = ["{"];
  for (const [key, value] of topFields) {
    lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)},`);
  }
  lines.push('  "families": [');
  snapshot.families.forEach((family, familyIdx) => {
    const familyComma = familyIdx < snapshot.families.length - 1 ? "," : "";
    lines.push("    {");
    const entries = Object.entries(family);
    entries.forEach(([key, value], entryIdx) => {
      const comma = entryIdx < entries.length - 1 ? "," : "";
      if (key === "points" && Array.isArray(value) && value.length > 0) {
        lines.push(`      ${JSON.stringify(key)}: [`);
        value.forEach((item, itemIdx) => {
          lines.push(`        ${JSON.stringify(item)}${itemIdx < value.length - 1 ? "," : ""}`);
        });
        lines.push(`      ]${comma}`);
      } else {
        lines.push(`      ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
      }
    });
    lines.push(`    }${familyComma}`);
  });
  lines.push("  ]");
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/** The app ships the measurements, not the paths of the local records behind them. */
export function withoutReceiptPaths(snapshot) {
  const families = snapshot.families.map((family) => ({
    ...family,
    points: family.points.map(({ receiptPath: _receiptPath, ...point }) => point),
  }));
  return { ...snapshot, families };
}

export function formatSnapshotTs(snapshot) {
  return `// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Generated by scripts/build-speed-quality-frontier.mjs (row 2926) from committed same-Mac
// benchmark receipts. Do not edit by hand: re-run the benchmark and aggregator.
export const SPEED_QUALITY_FRONTIER_SNAPSHOT = ${formatCompactFrontierJson(withoutReceiptPaths(snapshot)).trimEnd()} as const;
`;
}

function runCli() {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 ? process.argv[index + 1] : fallback;
  };
  const root = resolve(arg("root", "."));
  const frontierDir = arg("frontier-dir", null) ? resolve(arg("frontier-dir")) : null;
  const plans = arg("plans", null) ? JSON.parse(readFileSync(resolve(arg("plans")), "utf8")) : {};
  const timestamp = arg("timestamp", null);
  const checkOnly = process.argv.includes("--check");
  const jsonOut = arg("json", "docs/parity-workstreams/receipts/row2926-speed-quality-frontier/frontier-snapshot.json");
  const tsOut = arg("ts", "packages/shared/src/speed-quality-frontier-snapshot.ts");
  const publicJsonOut = arg("public-json", "website/src/data/speed-quality-frontier.json");
  const svgOut = arg("svg", "website/src/assets/speed-quality-frontier.svg");

  const snapshot = aggregateCommittedReceipts(root, { frontierDir, plans, timestamp });
  const publicSnapshot = sanitizeSnapshotForPublic(snapshot);

  if (!checkOnly) {
    const write = (rel, content) => {
      const target = resolve(root, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    };
    if (jsonOut) write(jsonOut, `${JSON.stringify(snapshot, null, 2)}\n`);
    if (tsOut) write(tsOut, formatSnapshotTs(snapshot));
    if (publicJsonOut) write(publicJsonOut, formatCompactFrontierJson(publicSnapshot));
    if (svgOut) write(svgOut, renderFrontierSvg(publicSnapshot));
  }

  for (const f of snapshot.families) {
    const gapText = f.gap ? `gap: ${f.gap.summary}` : f.onOrBeyond ? "on/beyond frontier" : "quality/competitors pending";
    process.stdout.write(`${f.family} [${f.status}]: ${f.points.length} measured (${f.qualityMeasuredCount} scored), ${f.notMeasured.length} unmeasured — ${gapText}\n`);
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  runCli();
}
