// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure helpers for scripts/bench-agent-footprint.mts (specs/agent-footprint-bench.md).

export function median(values) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(values) {
  return { median: median(values), min: Math.min(...values), max: Math.max(...values), n: values.length };
}

/** Parses the stderr tail of `/usr/bin/time -l` (macOS) or `-v` (Linux). */
export function parseTimeOutput(text) {
  const num = (re) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const mac = /^\s*([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/mu.exec(text);
  if (mac) {
    return {
      wallSeconds: Number(mac[1]),
      cpuSeconds: Math.round((Number(mac[2]) + Number(mac[3])) * 100) / 100,
      maxRssBytes: num(/^\s*(\d+)\s+maximum resident set size/mu),
      blockIn: num(/^\s*(\d+)\s+block input operations/mu),
      blockOut: num(/^\s*(\d+)\s+block output operations/mu),
    };
  }
  const user = num(/User time \(seconds\):\s*([\d.]+)/u);
  if (user === undefined) return undefined;
  const wall = /Elapsed \(wall clock\) time[^:]*:\s*(?:(\d+):)?(\d+):([\d.]+)/u.exec(text);
  return {
    wallSeconds: wall ? Number(wall[1] ?? 0) * 3600 + Number(wall[2]) * 60 + Number(wall[3]) : undefined,
    cpuSeconds: user + (num(/System time \(seconds\):\s*([\d.]+)/u) ?? 0),
    maxRssBytes: (num(/Maximum resident set size \(kbytes\):\s*(\d+)/u) ?? 0) * 1024,
    blockIn: num(/File system inputs:\s*(\d+)/u),
    blockOut: num(/File system outputs:\s*(\d+)/u),
  };
}

const MB = 1024 * 1024;
export const METRICS = [
  { key: "peakSumRssMb", label: "Peak RSS, all tasks summed (MB)", digits: 1 },
  { key: "peakProcRssMb", label: "Peak RSS, largest process (MB)", digits: 1 },
  { key: "cpuSeconds", label: "CPU time, user+sys, all tasks (s)", digits: 2 },
  { key: "avgCpuPercent", label: "Average CPU (% of one core, over wall time)", digits: 0 },
  { key: "wallSeconds", label: "Wall time (s)", digits: 2 },
  { key: "blockIn", label: "Block input operations", digits: 0 },
  { key: "blockOut", label: "Block output operations", digits: 0 },
  { key: "diskBytesKb", label: "Files left on disk (KB)", digits: 0 },
  { key: "energyJoules", label: "CPU energy, all task processes (J, proc_pid_rusage, lower bound)", digits: 2 },
  { key: "diskReadMb", label: "Disk bytes read, all task processes (MB)", digits: 2 },
  { key: "diskWriteMb", label: "Disk bytes written, all task processes (MB)", digits: 2 },
  { key: "systemDiskReadMb", label: "System disk bytes read, whole machine (MB, IOKit)", digits: 2 },
  { key: "systemDiskWriteMb", label: "System disk bytes written, whole machine (MB, IOKit)", digits: 2 },
  { key: "idleDiskWriteMbPerSecond", label: "Idle disk writes before the run (MB/s, IOKit)", digits: 3 },
  { key: "peakFootprintMb", label: "Peak physical footprint, all tasks summed (MB)", digits: 1 },
  { key: "instructionsBillions", label: "Instructions retired, all task processes (billions)", digits: 2 },
];

/** Turns one repeat (all tasks, plus sampled peak) into the metric record. */
export function repeatMetrics({ tasks, peakSumRssBytes, wallSeconds, diskBytes, rusage, systemDisk }) {
  const sum = (key) => tasks.reduce((total, task) => total + (task[key] ?? 0), 0);
  const cpuSeconds = sum("cpuSeconds");
  return {
    peakSumRssMb: peakSumRssBytes / MB,
    peakProcRssMb: Math.max(...tasks.map((task) => task.maxRssBytes ?? 0)) / MB,
    cpuSeconds,
    avgCpuPercent: wallSeconds > 0 ? (cpuSeconds / wallSeconds) * 100 : 0,
    wallSeconds,
    blockIn: sum("blockIn"),
    blockOut: sum("blockOut"),
    diskBytesKb: diskBytes / 1024,
    // proc_pid_rusage counters exist on macOS only; elsewhere they are 0 and the table says so by showing 0.
    energyJoules: (rusage?.energyNj ?? 0) / 1e9,
    diskReadMb: (rusage?.diskReadBytes ?? 0) / MB,
    diskWriteMb: (rusage?.diskWriteBytes ?? 0) / MB,
    // Physical block-device bytes (IOKit): not cache hits, so this is the disk I/O the page cache could not absorb.
    systemDiskReadMb: (systemDisk?.readBytes ?? 0) / MB,
    systemDiskWriteMb: (systemDisk?.writeBytes ?? 0) / MB,
    idleDiskWriteMbPerSecond: (systemDisk?.idleWriteBytesPerSecond ?? 0) / MB,
    peakFootprintMb: (rusage?.peakFootprintBytes ?? 0) / MB,
    instructionsBillions: (rusage?.instructions ?? 0) / 1e9,
  };
}

export function summarizeRepeats(repeats) {
  const result = {};
  for (const { key } of METRICS) result[key] = summarize(repeats.map((repeat) => repeat[key]));
  return result;
}

const fmt = (value, digits) => value.toFixed(digits);
const cell = (s, digits) => `${fmt(s.median, digits)} (${fmt(s.min, digits)}..${fmt(s.max, digits)})`;

export function singleTable(report) {
  const rows = METRICS.map((m) => `| ${m.label} | ${cell(report.summary[m.key], m.digits)} |`);
  return [
    `### ${report.label}`,
    "",
    `${report.config.tasks} parallel tasks x ${report.config.repeats} repeats, ${report.config.steps} write steps of ${report.config.payloadKb} KB each. Cells are median (min..max).`,
    "",
    "| Metric | Value |",
    "| --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

export function compareWarnings(before, after) {
  const warnings = [];
  for (const key of ["tasks", "steps", "payloadKb"]) {
    if (before.config[key] !== after.config[key]) warnings.push(`${key} differs (${before.config[key]} vs ${after.config[key]}).`);
  }
  for (const key of ["platform", "arch", "cpuModel", "totalMemMb"]) {
    if (before.environment[key] !== after.environment[key]) warnings.push(`environment ${key} differs; numbers are not comparable.`);
  }
  if (before.environment.bundleSha256 === after.environment.bundleSha256) warnings.push("Both runs used the same bundle (identical SHA-256); differences are noise.");
  return warnings;
}

export function compareTable(before, after) {
  const rows = METRICS.map((m) => {
    const b = before.summary[m.key];
    const a = after.summary[m.key];
    const change = b.median === 0 ? (a.median === 0 ? "0%" : "n/a") : `${((a.median - b.median) / b.median) * 100 >= 0 ? "+" : ""}${(((a.median - b.median) / b.median) * 100).toFixed(1)}%`;
    return `| ${m.label} | ${cell(b, m.digits)} | ${cell(a, m.digits)} | ${change} |`;
  });
  const warnings = compareWarnings(before, after).map((w) => `> Warning: ${w}`);
  return [
    `## Agent runtime footprint: ${before.label} -> ${after.label}`,
    "",
    `${after.config.tasks} parallel tasks x ${after.config.repeats} repeats on ${after.environment.cpuModel}, ${after.environment.platform}/${after.environment.arch}, Node ${after.environment.node}. Cells are median (min..max); change compares medians.`,
    "",
    ...warnings,
    ...(warnings.length ? [""] : []),
    `| Metric | ${before.label} | ${after.label} | Change |`,
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `Bundles: ${before.label} \`${before.environment.bundleSha256.slice(0, 12)}\`, ${after.label} \`${after.environment.bundleSha256.slice(0, 12)}\`.`,
    "",
  ].join("\n");
}
