// `pnpm --filter @orvlet/ui perf:render` (specs/render-profiling-harness.md).
import { writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { FIXTURE_SEED } from "./fixtures.js";
import { renderReport } from "./report.js";
import { SCENARIOS, type RunResult, type ScenarioName } from "./scenarios.js";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    runs: { type: "string", default: "7" }, scenario: { type: "string", default: "all" },
    target: { type: "string", default: "jsdom" }, throttle: { type: "string" },
    out: { type: "string" }, json: { type: "string" }, "chromium-path": { type: "string" },
  },
});
const fail = (message: string, code = 2): never => { process.stderr.write(`${message}\n`); process.exit(code); };
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1) fail("--runs must be a positive integer.");
const throttle = values.throttle === undefined ? null : Number(values.throttle);
if (throttle !== null && !(throttle >= 1)) fail("--throttle must be a number >= 1.");
if (!["jsdom", "chromium", "electron"].includes(values.target ?? "")) fail("--target must be jsdom, chromium or electron.");
if (values.target === "jsdom" && throttle !== null) fail("CPU throttling needs --target chromium (CDP); jsdom runs in Node.");
const names: ScenarioName[] = values.scenario === "all" ? [...SCENARIOS] : SCENARIOS.filter((s) => s === values.scenario);
if (names.length === 0) fail(`Unknown scenario. Use ${SCENARIOS.join(", ")} or all.`);

const results: Record<string, RunResult[]> = Object.fromEntries(names.map((n) => [n, []]));
const note = (name: string, r: RunResult, i: number) => process.stderr.write(`${name} run ${i + 1}/${runs}: ${r.commits} commits, completed=${r.completed}\n`);
let cpu = cpus()[0]?.model ?? "unknown";
let target: string = values.target;
if (values.target === "jsdom") {
  const { runInJsdom } = await import("./run-jsdom.js");
  for (const name of names) {
    for (let i = 0; i <= runs; i += 1) {
      const r = await runInJsdom(name);
      if (i > 0) { results[name]!.push(r); note(name, r, i - 1); }
    }
  }
} else if (values.target === "electron") {
  const { runInElectron } = await import("./run-electron.js");
  const info = await runInElectron(names, runs, { throttle }, (name, r, i) => { results[name]!.push(r); note(name, r, i); });
  target = `electron (${info.userAgent.match(/Electron\/[\d.]+/u)?.[0] ?? "unknown"}, ${info.userAgent.match(/Chrome\/[\d.]+/u)?.[0] ?? ""})`;
} else {
  const { runInChromium, findChromium } = await import("./run-chromium.js");
  if (!(await findChromium(values["chromium-path"]))) fail("No local Chromium found (install one with playwright or set ORVLET_CHROMIUM_PATH).");
  const info = await runInChromium(names, runs, { throttle, executablePath: values["chromium-path"] }, (name, r, i) => { results[name]!.push(r); note(name, r, i); });
  target = `chromium (${info.userAgent.match(/Chrome\/[\d.]+/u)?.[0] ?? "unknown"})`;
}
const react = createRequire(import.meta.url)("react/package.json").version as string;
const meta = { target, throttle, runs, node: process.version, react, cpu, seed: FIXTURE_SEED };
const report = renderReport(meta, results);
process.stdout.write(`${report}\n`);
if (values.out) await writeFile(values.out, `${report}\n`);
if (values.json) await writeFile(values.json, JSON.stringify({ meta, results }, null, 2));
const incomplete = Object.entries(results).filter(([, rs]) => rs.some((r) => !r.completed));
if (incomplete.length) fail(`Replay did not render the final fixture sentence: ${incomplete.map(([n]) => n).join(", ")}.`, 1);
process.exit(0);
