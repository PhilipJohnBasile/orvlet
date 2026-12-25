// Pure helpers for the packaged-app startup, first-turn and memory metrics (ledger row 1618):
// statistics, phase timelines from the app's own local startup marks, process classification and
// CPU-profile summaries. No I/O; tests/desktop-startup-metrics.row1618.test.mjs covers them.

/** Startup marks the renderer mirrors on window.__ORVLET_STARTUP_TRACE__ (specs/standalone-desktop.md). */
export const RENDERER_STARTUP_MARKS = [
  "rendererStart",
  "cachedShellCommit",
  "cachedShellPainted",
  "firstStartupState",
  "databaseReady",
  "servicePort",
  "businessRootRender",
  "rootRestoreDone",
  "liveShellCommit",
  "liveShellRevealed",
];

/** Main-process launch marks passed to the renderer in its URL (T0..T3). */
export const MAIN_LAUNCH_MARKS = ["createdAt", "mainStart", "appReady", "loadUrl"];

/** Milliseconds of every known mark after process creation (T0); unknown or missing marks are omitted. */
export function startupTimeline(launchMarks, startupTrace, extra = {}) {
  if (!launchMarks || !Number.isFinite(launchMarks.createdAt)) return null;
  const origin = launchMarks.createdAt;
  const timeline = {};
  for (const mark of MAIN_LAUNCH_MARKS.slice(1)) {
    if (Number.isFinite(launchMarks[mark])) timeline[mark] = launchMarks[mark] - origin;
  }
  for (const mark of RENDERER_STARTUP_MARKS) {
    const value = startupTrace?.[mark];
    if (Number.isFinite(value)) timeline[mark] = value - origin;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (Number.isFinite(value)) timeline[name] = value - origin;
  }
  return timeline;
}

/** Linear-interpolated quantile of finite numbers (q in [0, 1]); null for an empty sample. */
export function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** n, min, median, p90, max and mean of a sample, rounded to 0.1. */
export function summarize(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return { n: 0 };
  const round = (value) => Math.round(value * 10) / 10;
  return {
    n: finite.length,
    min: round(Math.min(...finite)),
    median: round(quantile(finite, 0.5)),
    p90: round(quantile(finite, 0.9)),
    max: round(Math.max(...finite)),
    mean: round(finite.reduce((sum, value) => sum + value, 0) / finite.length),
  };
}

/** Summaries of every numeric field across records: { field: summarize(...) }. */
export function summarizeRecords(records) {
  const fields = new Set();
  for (const record of records) {
    for (const [key, value] of Object.entries(record ?? {})) if (Number.isFinite(value)) fields.add(key);
  }
  return Object.fromEntries([...fields].sort().map((field) => [field, summarize(records.map((record) => record?.[field]))]));
}

/**
 * Role of one Electron process from app.getAppMetrics(): main, renderer, gpu, local-host,
 * scheduler, network, storage, other-utility. The Local Host and scheduler are utility processes
 * named by Main (formatOrvletHostProcessName / "orvlet-cron-scheduler").
 */
export function classifyElectronProcess(metric) {
  const name = `${metric?.name ?? ""} ${metric?.serviceName ?? ""}`.toLowerCase();
  switch (metric?.type) {
    case "Browser":
      return "main";
    case "Tab":
      return "renderer";
    case "GPU":
      return "gpu";
    case "Utility":
      if (/orvlet-host\b|orvlet-host-/.test(name)) return "local-host";
      if (name.includes("orvlet-cron-scheduler")) return "scheduler";
      if (name.includes("network")) return "network";
      if (name.includes("storage")) return "storage";
      return "other-utility";
    default:
      return String(metric?.type ?? "unknown").toLowerCase();
  }
}

/** Parses `ps -Ao pid=,ppid=,rss=,comm=` output into { pid, ppid, rssKiB, command } rows. */
export function parsePsTable(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssKiB: Number(match[3]), command: match[4] });
  }
  return rows;
}

/** Every process below rootPid (the root included), from parsePsTable rows. */
export function descendantsOf(rows, rootPid) {
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const result = [];
  const root = rows.find((row) => row.pid === rootPid);
  if (root) result.push(root);
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      result.push(child);
      queue.push(child.pid);
    }
  }
  return result;
}

/**
 * Memory by role in MiB: Electron processes from getAppMetrics (workingSetSize, KiB) classified by
 * classifyElectronProcess, plus every other descendant process of Main from ps (resident set
 * size) as "child:<executable basename>". Each pid is counted once.
 */
export function memoryByRole(appMetrics, psRows, mainPid) {
  const roles = {};
  const add = (role, kib) => {
    roles[role] = Math.round(((roles[role] ?? 0) + kib / 1024) * 10) / 10;
  };
  const electronPids = new Set();
  for (const metric of appMetrics ?? []) {
    electronPids.add(metric.pid);
    add(classifyElectronProcess(metric), Number(metric.memory?.workingSetSize ?? 0));
  }
  for (const row of descendantsOf(psRows ?? [], mainPid)) {
    if (electronPids.has(row.pid)) continue;
    const base = row.command.split("/").pop() || row.command;
    add(`child:${base}`, row.rssKiB);
  }
  const total = Object.values(roles).reduce((sum, value) => sum + value, 0);
  return { ...roles, total: Math.round(total * 10) / 10 };
}

/**
 * Self and total (inclusive) sample time per function and self time per script URL of a V8
 * .cpuprofile (Profiler.stop result). Times in ms; `top` limits each list.
 */
export function summarizeCpuProfile(profile, { top = 25 } = {}) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const deltas = profile.timeDeltas ?? [];
  const selfMicros = new Map();
  for (let index = 0; index < profile.samples.length; index += 1) {
    const id = profile.samples[index];
    const delta = deltas[index + 1] ?? deltas[index] ?? 0;
    selfMicros.set(id, (selfMicros.get(id) ?? 0) + Math.max(0, delta));
  }
  const label = (node) => {
    const frame = node.callFrame;
    const url = frame.url ? frame.url.replace(/^.*\/(out|app\.asar)\//, "$1/") : "";
    return `${frame.functionName || "(anonymous)"} ${url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
  };
  const byFunction = new Map();
  const byUrl = new Map();
  const inclusive = new Map();
  for (const [id, micros] of selfMicros) {
    const node = nodes.get(id);
    if (!node) continue;
    const key = label(node);
    byFunction.set(key, (byFunction.get(key) ?? 0) + micros);
    const url = node.callFrame.url || `(${node.callFrame.functionName || "native"})`;
    byUrl.set(url, (byUrl.get(url) ?? 0) + micros);
    // Inclusive time: each sample counts once for every distinct frame label on its stack.
    const seen = new Set();
    for (let current = id; current !== undefined; current = parent.get(current)) {
      const frameKey = label(nodes.get(current));
      if (seen.has(frameKey)) continue;
      seen.add(frameKey);
      inclusive.set(frameKey, (inclusive.get(frameKey) ?? 0) + micros);
    }
  }
  const toRows = (map) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([name, micros]) => ({ name, ms: Math.round(micros / 100) / 10 }));
  const totalMicros = [...selfMicros.values()].reduce((sum, value) => sum + value, 0);
  return {
    durationMs: Math.round((profile.endTime - profile.startTime) / 100) / 10,
    sampledMs: Math.round(totalMicros / 100) / 10,
    topSelf: toRows(byFunction),
    topInclusive: toRows(inclusive),
    topScriptsSelf: toRows(byUrl),
  };
}
