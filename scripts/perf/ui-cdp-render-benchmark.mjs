#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reusable Vite production-bundle Playwright + CDP UI render performance benchmark CLI (row 3323).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildFixture, readCounters, renderIteration, validateRenderedIteration } from "./ui-cdp-render-pass.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const CDP_METRIC_NAMES = Object.freeze([
  "RecalcStyleDuration", "LayoutDuration", "ScriptDuration", "TaskDuration",
  "JSHeapUsedSize", "Nodes", "LayoutCount", "RecalcStyleCount",
]);
const CUMULATIVE_METRICS = new Set(["RecalcStyleDuration", "LayoutDuration", "ScriptDuration", "TaskDuration", "LayoutCount", "RecalcStyleCount"]);
export const SCENARIO_REGISTRY = Object.freeze({
  "reasoning-stream-fold": {
    id: "reasoning-stream-fold",
    description: "Streaming reasoning updates and disclosure clicks in the production turn group.",
    fixture: "scripts/perf/fixtures/reasoning-stream-fold.tsx",
    baselineFiles: [
      "packages/ui/src/v4/ConversationTurnGroup.tsx", "packages/ui/src/v4/ConversationRowView.tsx",
      "packages/ui/src/v4/conversationTurnRenderUnits.ts", "packages/ui/src/v4/conversationAssistantWorkItems.ts",
      "packages/ui/src/v4/assistantSummaryGroups.ts", "packages/ui/src/components/ai-elements/reasoning.tsx",
      "packages/ui/src/components/ui/collapsible.tsx",
    ],
    stepsPerIteration: 40,
  },
  "transcript-virtual-scroll": {
    id: "transcript-virtual-scroll",
    description: "Long conversation transcript virtualized scroll and markdown incremental updates.",
    baselineFiles: ["packages/ui/src/v4/ConversationTurnGroup.tsx"],
    stepsPerIteration: 50,
  },
  "composer-input-burst": {
    id: "composer-input-burst",
    description: "Rapid composer typing and attachment chip updates during active streaming.",
    baselineFiles: ["packages/ui/src/LexicalChatInput.tsx"],
    stepsPerIteration: 60,
  },
});
const CPU_ONLY_ARGS = Object.freeze([
  "--disable-gpu", "--disable-gpu-compositing", "--disable-gpu-rasterization",
  "--disable-accelerated-2d-canvas", "--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader",
]);

function parseIntInRange(raw, flag, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be an integer in [${min}, ${max}] (received "${raw}").`);
  return n;
}

export function parseCliArgs(argv) {
  const options = {
    scenario: "reasoning-stream-fold", fixture: undefined, output: undefined, baseline: undefined,
    dryRun: false, cpuOnly: false, iterations: 5, warmup: 1, viewport: "desktop", theme: "dark",
    regressionThresholdPct: 15, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`Missing value for option "${arg}".`);
      i += 1;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--cpu-only") options.cpuOnly = true;
    else if (arg === "--scenario") options.scenario = next();
    else if (arg === "--fixture") options.fixture = next();
    else if (arg === "--output") options.output = next();
    else if (arg === "--baseline") options.baseline = next();
    else if (arg === "--iterations") options.iterations = parseIntInRange(next(), "--iterations", 1, 200);
    else if (arg === "--warmup") options.warmup = parseIntInRange(next(), "--warmup", 0, 50);
    else if (arg === "--viewport") options.viewport = next();
    else if (arg === "--theme") options.theme = next();
    else if (arg === "--regression-threshold-pct") {
      const value = Number(next());
      if (!Number.isFinite(value) || value < 0) throw new Error("--regression-threshold-pct must be a non-negative number.");
      options.regressionThresholdPct = value;
    } else throw new Error(`Unknown CLI option "${arg}". Use --help for supported flags.`);
  }
  if (!options.help) {
    if (!options.fixture && !Object.hasOwn(SCENARIO_REGISTRY, options.scenario)) {
      throw new Error(`Unknown scenario "${options.scenario}". Known scenarios: ${Object.keys(SCENARIO_REGISTRY).join(", ")} (or pass --fixture <path>).`);
    }
    if (options.viewport !== "desktop" && options.viewport !== "mobile") throw new Error(`Invalid --viewport "${options.viewport}". Expected "desktop" or "mobile".`);
    if (options.theme !== "dark" && options.theme !== "light") throw new Error(`Invalid --theme "${options.theme}". Expected "dark" or "light".`);
  }
  return options;
}

export function buildChromiumLaunchOptions({ cpuOnly = false, executablePath, channel } = {}) {
  return { headless: true, args: cpuOnly ? [...CPU_ONLY_ARGS] : [], ...(executablePath ? { executablePath } : channel ? { channel } : {}) };
}

const roundMetric = (value) => Math.round(value * 1_000_000) / 1_000_000;

export function percentile(values, ratio) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  if (ratio <= 0) return Math.min(...values);
  if (ratio >= 1) return Math.max(...values);
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * ratio;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export const median = (values) => percentile(values, 0.5);

/** @returns {Record<string, number>} */
export function computeMetricDelta(before, after) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const name of CDP_METRIC_NAMES) {
    const prev = Number(before?.[name] ?? 0);
    const curr = Number(after?.[name] ?? 0);
    out[name] = CUMULATIVE_METRICS.has(name) ? Math.max(0, curr - prev) : curr;
  }
  return out;
}

/** @returns {Record<string, { count: number; min: number; max: number; mean: number; median: number; p95: number }>} */
export function aggregateMetricSamples(samples, extraKeys = []) {
  /** @type {Record<string, { count: number; min: number; max: number; mean: number; median: number; p95: number }>} */
  const aggregated = {};
  for (const key of [...CDP_METRIC_NAMES, ...extraKeys]) {
    const values = samples.map((s) => Number(s?.[key])).filter((v) => Number.isFinite(v));
    if (values.length === 0) { aggregated[key] = { count: 0, min: 0, max: 0, mean: 0, median: 0, p95: 0 }; continue; }
    const sum = values.reduce((acc, v) => acc + v, 0);
    aggregated[key] = {
      count: values.length, min: roundMetric(Math.min(...values)), max: roundMetric(Math.max(...values)),
      mean: roundMetric(sum / values.length), median: roundMetric(median(values)), p95: roundMetric(percentile(values, 0.95)),
    };
  }
  return aggregated;
}

export function compareAggregatedMetrics(baselineMetrics, candidateMetrics, { regressionThresholdPct = 15, identicalSources = false } = {}) {
  /** @type {Record<string, { baselineMedian: number; candidateMedian: number; medianDelta: number; medianDeltaPct: number; baselineP95: number; candidateP95: number; p95Delta: number; p95DeltaPct: number; regressed: boolean }>} */
  const deltas = {};
  /** @type {string[]} */
  const regressions = [];
  const unstable = [];
  for (const key of Object.keys(candidateMetrics)) {
    const base = baselineMetrics[key];
    const cand = candidateMetrics[key];
    if (!base || !cand) continue;
    const pct = (b, c) => (b === 0 ? (c === 0 ? 0 : 100) : roundMetric(((c - b) / b) * 100));
    const medianDeltaPct = pct(base.median, cand.median);
    const p95DeltaPct = pct(base.p95, cand.p95);
    const regressed = medianDeltaPct > regressionThresholdPct || p95DeltaPct > regressionThresholdPct;
    deltas[key] = {
      baselineMedian: base.median, candidateMedian: cand.median, medianDelta: roundMetric(cand.median - base.median), medianDeltaPct,
      baselineP95: base.p95, candidateP95: cand.p95, p95Delta: roundMetric(cand.p95 - base.p95), p95DeltaPct, regressed,
    };
    if (regressed) regressions.push(key);
    if (identicalSources && Math.max(Math.abs(medianDeltaPct), Math.abs(p95DeltaPct)) > regressionThresholdPct) unstable.push(key);
  }
  return { regressionThresholdPct, identicalSources, unstable, regressions, passed: !regressions.length && !unstable.length, metrics: deltas };
}

function synthesizeDryRunSamples(scenarioId, iterations, scale = 1) {
  let seed = 0;
  for (let i = 0; i < scenarioId.length; i += 1) seed = (seed * 31 + scenarioId.charCodeAt(i)) % 997;
  return Array.from({ length: iterations }, (_, i) => {
    const jitter = 1 + ((seed + i * 17) % 11) * 0.01;
    return {
      RecalcStyleDuration: roundMetric(0.0042 * scale * jitter),
      LayoutDuration: roundMetric(0.0031 * scale * jitter),
      ScriptDuration: roundMetric(0.0185 * scale * jitter),
      TaskDuration: roundMetric(0.029 * scale * jitter),
      JSHeapUsedSize: Math.round(24_500_000 * scale * jitter),
      Nodes: Math.round(1420 * scale + i * 2),
      LayoutCount: Math.round(18 * scale + (i % 3)),
      RecalcStyleCount: Math.round(24 * scale + (i % 4)),
      frameP95Ms: roundMetric(8.4 * scale * jitter),
      frameMaxMs: roundMetric(12.2 * scale * jitter),
    };
  });
}

async function writeReportAtomically(outputPath, report) {
  const resolved = resolve(outputPath);
  await mkdir(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await rename(tempPath, resolved);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function loadBaselineReportFile(baselineArg) {
  if (!baselineArg?.endsWith(".json")) return null;
  const parsed = JSON.parse(await readFile(resolve(baselineArg), "utf8"));
  return parsed?.candidate?.metrics ?? parsed?.metrics ?? null;
}

export async function resolveGitBaselineFiles(gitRef, relativePaths, cwd = REPO_ROOT) {
  const overrides = new Map();
  for (const relPath of relativePaths) {
    const { stdout } = await execFileAsync("git", ["show", `${gitRef}:${relPath}`], { cwd });
    overrides.set(resolve(cwd, relPath), stdout);
  }
  return overrides;
}

export async function runDryRunBenchmark(options) {
  const launchOptions = buildChromiumLaunchOptions({ cpuOnly: options.cpuOnly });
  const candidateSamples = synthesizeDryRunSamples(options.scenario, options.iterations, 0.94);
  const candidateMetrics = aggregateMetricSamples(candidateSamples, ["frameP95Ms", "frameMaxMs"]);
  let baselineMetrics = null;
  let baselineSource = null;
  if (options.baseline) {
    const fromFile = await loadBaselineReportFile(options.baseline).catch(() => null);
    if (fromFile) {
      baselineMetrics = fromFile;
      baselineSource = { kind: "json-report", target: resolve(options.baseline) };
    } else {
      baselineMetrics = aggregateMetricSamples(synthesizeDryRunSamples(options.scenario, options.iterations, 1.0), ["frameP95Ms", "frameMaxMs"]);
      baselineSource = { kind: "git-ref-simulated-dry-run", target: options.baseline };
    }
  }
  const comparison = baselineMetrics
    ? compareAggregatedMetrics(baselineMetrics, candidateMetrics, { regressionThresholdPct: options.regressionThresholdPct })
    : null;
  const report = {
    version: 1, mode: "dry-run", browserLaunched: false, gpuUsed: false, generatedAt: new Date().toISOString(),
    config: { scenario: options.scenario, fixture: options.fixture ?? null, iterations: options.iterations, warmup: options.warmup, viewport: options.viewport, theme: options.theme, cpuOnly: options.cpuOnly, launchOptions },
    candidate: { samples: candidateSamples, metrics: candidateMetrics },
    ...(baselineMetrics ? { baseline: { source: baselineSource, metrics: baselineMetrics }, comparison } : {}),
  };
  if (options.output) await writeReportAtomically(options.output, report);
  return report;
}

async function runProductionPass({ entryPath, artifactDir, baselineOverrides, options }) {
  const { chromium } = await import("playwright-core");
  const scenario = SCENARIO_REGISTRY[options.scenario];
  const { server, modules } = await buildFixture({
    repoRoot: REPO_ROOT, entryPath, artifactDir, files: scenario?.baselineFiles ?? [], overrides: baselineOverrides,
  });
  const launchOptions = buildChromiumLaunchOptions({ cpuOnly: options.cpuOnly, executablePath: process.env.CHROME_EXECUTABLE_PATH });
  const samples = [];
  const evidence = [];
  let browser;
  try {
    browser = await chromium.launch(launchOptions);
    const mobile = options.viewport === "mobile";
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: 900 }, isMobile: mobile, hasTouch: mobile });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const readMetrics = async () => readCounters((await cdp.send("Performance.getMetrics")).metrics, CDP_METRIC_NAMES);
    const url = server.resolvedUrls.local[0];
    const response = await page.goto(`${url}?mobile=${mobile}&theme=${options.theme}`);
    if (!response?.ok()) throw new Error("Benchmark page did not load.");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const iterate = async () => {
      if (errors.length) throw new Error(errors.join("\n"));
      const result = await page.evaluate(renderIteration, scenario?.stepsPerIteration ?? 40);
      if (errors.length) throw new Error(errors.join("\n"));
      validateRenderedIteration(result.evidence, isReasoningFixture(entryPath));
      return result;
    };
    for (let w = 0; w < options.warmup; w++) await iterate();
    for (let iter = 0; iter < options.iterations; iter++) {
      const before = await readMetrics();
      const { frames, evidence: sample } = await iterate();
      const after = await readMetrics();
      evidence.push(sample);
      samples.push({
        ...computeMetricDelta(before, after),
        frameP95Ms: roundMetric(percentile(frames, 0.95)),
        frameMaxMs: roundMetric(Math.max(...frames)),
      });
    }
    await page.close();
    if (errors.length) throw new Error(errors.join("\n"));
    return { samples, metrics: aggregateMetricSamples(samples, ["frameP95Ms", "frameMaxMs"]), modules, evidence,
      browserVersion: browser.version(), launchOptions };
  } finally {
    try { await browser?.close(); } finally { await server.close(); }
  }
}

const relativeFixture = (file) => relative(REPO_ROOT, resolve(REPO_ROOT, file));

const isReasoningFixture = (file) => relativeFixture(file) === SCENARIO_REGISTRY["reasoning-stream-fold"].fixture;

export function validateLiveBaseline(report, options) {
  if (report?.mode !== "live-cdp" || report.browserLaunched !== true) throw new Error("Expected a live CDP baseline.");
  for (const field of ["scenario", "fixture", "viewport", "cpuOnly", "theme", "iterations", "warmup"]) {
    if (report.config?.[field] !== options[field]) throw new Error("Baseline configuration mismatch: " + field);
  }
  const { samples, evidence, modules, metrics, browserVersion } = report.candidate ?? {};
  const required = isReasoningFixture(options.fixture) ? SCENARIO_REGISTRY["reasoning-stream-fold"].baselineFiles : [];
  if (!browserVersion || [relativeFixture(options.fixture), ...required].some((path) => !/^[0-9a-f]{64}$/u.test(modules?.[path] ?? "")) ||
    !Array.isArray(samples) || !Array.isArray(evidence) ||
    samples.length !== options.iterations || evidence.length !== options.iterations) {
    throw new Error("Missing baseline render evidence.");
  }
  const scenario = SCENARIO_REGISTRY[options.scenario];
  for (const sample of evidence) {
    if (!(sample?.mutations > 0) || sample.steps !== (scenario?.stepsPerIteration ?? 40)) {
      throw new Error("Incomplete baseline DOM activity.");
    }
    validateRenderedIteration(sample, isReasoningFixture(options.fixture));
  }
  const calculated = aggregateMetricSamples(samples, ["frameP95Ms", "frameMaxMs"]);
  for (const [key, expected] of Object.entries(calculated)) {
    const item = metrics?.[key];
    if (item?.count !== options.iterations || samples.some((value) => !Number.isFinite(value?.[key])) ||
      Object.keys(expected).some((field) => item[field] !== expected[field])) {
      throw new Error("Incomplete baseline metric: " + key);
    }
  }
  return metrics;
}

export async function runLiveBenchmark(parsed) {
  const registered = SCENARIO_REGISTRY[parsed.scenario];
  const options = { ...parsed, fixture: parsed.fixture ?? registered?.fixture };
  if (!options.fixture) throw new Error("This scenario needs --fixture <path>.");
  const root = resolve(REPO_ROOT, ".tmp/ui-cdp-render-benchmark", randomUUID());
  const pass = (name, baselineOverrides = null) => runProductionPass({
    entryPath: options.fixture, artifactDir: join(root, name), baselineOverrides, options,
  });
  try {
    let baseline;
    if (options.baseline?.endsWith(".json")) {
      const recorded = JSON.parse(await readFile(resolve(options.baseline), "utf8"));
      const metrics = validateLiveBaseline(recorded, options);
      const { browserVersion, modules } = recorded.candidate;
      baseline = { source: { kind: "json-report", target: resolve(options.baseline) }, metrics, browserVersion, modules };
    } else if (options.baseline) {
      if (!registered?.baselineFiles?.length) throw new Error("Git comparison requires a registered scenario.");
      const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "--end-of-options", options.baseline + "^{commit}"], { cwd: REPO_ROOT });
      const commit = stdout.trim();
      const overrides = await resolveGitBaselineFiles(commit, registered.baselineFiles);
      baseline = { source: { kind: "git-ref", target: options.baseline, commit }, ...await pass("baseline", overrides) };
    }
    const candidate = await pass("candidate");
    if (baseline && (candidate.browserVersion !== baseline.browserVersion ||
      candidate.modules[relativeFixture(options.fixture)] !== baseline.modules[relativeFixture(options.fixture)])) {
      throw new Error("Incompatible baseline browser or fixture.");
    }
    const { scenario, fixture, iterations, warmup, viewport, theme, cpuOnly } = options;
    const report = {
      version: 1, mode: "live-cdp", browserLaunched: true, gpuUsed: !cpuOnly, generatedAt: new Date().toISOString(),
      config: { scenario, fixture, iterations, warmup, viewport, theme, cpuOnly, launchOptions: candidate.launchOptions },
      candidate,
      ...(baseline ? { baseline, comparison: compareAggregatedMetrics(baseline.metrics, candidate.metrics, {
        ...options, identicalSources: Object.keys(candidate.modules).every((path) => candidate.modules[path] === baseline.modules[path]),
      }) } : {}),
    };
    if (options.output) await writeReportAtomically(options.output, report);
    return report;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const HELP_TEXT = [
  "Usage: node scripts/perf/ui-cdp-render-benchmark.mjs [options]",
  `  --scenario <name>              ${Object.keys(SCENARIO_REGISTRY).join(" | ")}`,
  "  --fixture <path>               TSX override (reasoning-stream-fold includes a fixture)",
  "  --output <path>                Write JSON benchmark report atomically",
  "  --baseline <git-ref|file.json> Git ref or JSON report for A/B median/p95 comparison",
  "  --dry-run                      Validate CLI & metric math with zero browser/GPU launch",
  "  --cpu-only                     Enforce Chromium --disable-gpu software rasterization",
  "  --iterations <n>               Measurement iterations (default: 5)",
  "  --warmup <n>                   Warmup passes (default: 1)",
  "  --viewport <desktop|mobile>    Viewport preset (default: desktop)",
  "  --theme <dark|light>           Theme parameter (default: dark)",
  "  --regression-threshold-pct <n> Max allowed median/p95 regression % (default: 15)",
  "  --help                         Show this help message",
].join("\n");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP_TEXT); process.exit(0); }
  const report = options.dryRun ? await runDryRunBenchmark(options) : await runLiveBenchmark(options);
  console.log(JSON.stringify(report, null, 2));
}
