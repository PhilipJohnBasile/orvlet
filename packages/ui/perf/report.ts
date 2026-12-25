import { REGIONS } from "./collector.js";
import type { RunResult, ScenarioName } from "./scenarios.js";
import { cell, summarize } from "./stats.js";

export interface ReportMeta { target: string; throttle: number | null; runs: number; node: string; react: string; cpu: string; seed: number }

export function renderReport(meta: ReportMeta, results: Record<string, RunResult[]>): string {
  const lines = [
    "# Render profile",
    "",
    `Target ${meta.target}${meta.throttle ? ` with CDP CPU throttling x${meta.throttle}` : ""}; ${meta.runs} measured runs after one warm-up; fixture seed ${meta.seed}; Node ${meta.node}; React ${meta.react}; ${meta.cpu}.`,
    "Cells are median (min..max, spread = (max-min)/median). Self time is the profiled region's actual duration minus its directly nested profiled regions.",
    "",
  ];
  for (const [name, runs] of Object.entries(results)) {
    lines.push(`## ${name as ScenarioName}`, "", "| Region | Renders | Actual ms | Self ms |", "| --- | --- | --- | --- |");
    for (const id of REGIONS) {
      const pick = (key: "renders" | "actualMs" | "selfMs") => summarize(runs.map((r) => r.regions[id]![key]));
      lines.push(`| ${id} | ${cell(pick("renders"), 0)} | ${cell(pick("actualMs"))} | ${cell(pick("selfMs"))} |`);
    }
    lines.push(
      "",
      "| Main thread | Value |",
      "| --- | --- |",
      `| Commits | ${cell(summarize(runs.map((r) => r.commits)), 0)} |`,
      `| Long tasks (>50 ms), count | ${cell(summarize(runs.map((r) => r.longTaskCount)), 0)} |`,
      `| Long tasks, total ms | ${cell(summarize(runs.map((r) => r.longTaskMs)))} |`,
      `| Frame gap, max ms over 16.7 | ${cell(summarize(runs.map((r) => r.frameGapMax)))} |`,
      `| Frame gap, p95 ms over 16.7 | ${cell(summarize(runs.map((r) => r.frameGapP95)))} |`,
      "",
    );
  }
  return lines.join("\n");
}
