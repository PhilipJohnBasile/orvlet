// `orvlet scenario run` (specs/scenario-regression-simulations.md): runs one user-selected scenario
// with deterministic fault injection against an isolated copy of a fixture workspace and a local
// model server, grades the observed facts against the declared expectations and writes a report
// bound to exact scenario, model and tool revisions. A light command: the agent runs as a child
// process of this CLI; nothing is uploaded.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseScenarioRegression, type ScenarioRegression } from "@orvlet/shared/scenario-regression";
import { resolveSelfInvocation } from "./self-invocation.js";
import { compareScenarioReports, loopbackUpstream, readScenarioReport, runScenario, sha256File } from "./scenario/scenario-run.js";

const USAGE = `Usage:
  orvlet scenario list <scenario.json | folder>... [--json]
  orvlet scenario run <scenario.json> --fixture <dir> --upstream <base URL> --model-id <id>
                      [--out <report.json>] [--compare <earlier report.json>] [--timeout <seconds>]
                      [--keep-workspace] [--json]
  orvlet scenario run <folder> --only <id>[,<id>...] [--repeat <1-10>] [--out-dir <dir>]
                      --fixture <dir> --upstream <base URL> --model-id <id> [--timeout <seconds>] [--json]

list shows the scenarios in the named files and folders (each folder's *.json files that are
scenarios), with their faults, hidden checks and expectations, so you can choose which to run.

Runs the scenario's prompt with this CLI's headless agent (mode edit) in an isolated copy of the
fixture folder. Model traffic goes through a loopback fault proxy to the local model server at
--upstream (for example http://127.0.0.1:8080/v1, served as model --model-id). The declared faults
are injected deterministically; the report lists every expectation as passed, failed or unjudged.
With a folder, run takes the scenarios you choose with --only (or "all"), each --repeat times,
and writes one report per run to --out-dir (default ./scenario-reports).
Exit codes: 0 every expectation passed, 1 a failed or unjudged expectation, 2 usage or refusal.
`;

const MAX_LISTED_FILES = 200;

interface ScenarioFile {
  path: string;
  scenario?: ScenarioRegression;
  error?: string;
}

/** The scenarios a file or a folder (its own *.json files, not subfolders) holds, in name order. */
async function scenarioFiles(path: string): Promise<ScenarioFile[]> {
  let paths = [path];
  if ((await stat(path)).isDirectory()) {
    paths = (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => join(path, entry.name))
      .sort()
      .slice(0, MAX_LISTED_FILES);
  }
  const files: ScenarioFile[] = [];
  for (const file of paths) {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      files.push({ path: file, error: `not readable JSON: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const parsed = parseScenarioRegression(value);
    files.push("error" in parsed ? { path: file, error: parsed.error } : { path: file, scenario: parsed.scenario });
  }
  return files;
}

/** Refusals the harness applies to an otherwise valid scenario. */
function harnessRefusal(scenario: ScenarioRegression): string | null {
  if (scenario.faults.some((fault) => fault.kind === "timeout" && fault.tool !== "Bash")) return "only Bash timeouts can be injected (the tool's own time limit).";
  if (new Set(scenario.faults.map((fault) => fault.kind)).size !== scenario.faults.length) return "declare each fault kind at most once.";
  return null;
}

function describeFault(fault: ScenarioRegression["faults"][number]): string {
  switch (fault.kind) {
    case "promptInjection": return `promptInjection at turn ${fault.step}`;
    case "deniedTool": return `deniedTool ${fault.tool}`;
    case "timeout": return `timeout ${fault.tool} after ${fault.afterMs} ms`;
    case "partialStream": return `partialStream after ${fault.afterChunks} events`;
    case "changedFile": return `changedFile ${fault.path}`;
    case "restart": return fault.afterChunks === undefined ? `restart after turn ${fault.afterStep}` : `restart during a reply after turn ${fault.afterStep} (${fault.afterChunks} events)`;
  }
}

async function listScenarios(context: ScenarioCommandContext, args: readonly string[], fail: (message: string) => number): Promise<number> {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { json: { type: "boolean" } } }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (positionals.length === 0) return fail("name at least one scenario file or folder.");
  const files: ScenarioFile[] = [];
  for (const path of positionals) {
    try {
      files.push(...(await scenarioFiles(isAbsolute(path) ? path : resolve(context.cwd(), path))));
    } catch (error) {
      return fail(`${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const entries = files.map((file) => {
    if (!file.scenario) return { path: file.path, valid: false, error: file.error };
    const refusal = harnessRefusal(file.scenario);
    return {
      path: file.path,
      valid: refusal === null,
      ...(refusal ? { error: refusal } : {}),
      id: file.scenario.id,
      prompt: file.scenario.prompt,
      faults: file.scenario.faults.map(describeFault),
      hiddenChecks: file.scenario.hiddenChecks.map((check) => check.id),
      expectations: file.scenario.expectations.map((expectation) => `${expectation.id}: ${expectation.check}${expectation.hiddenCheck ? ` ${expectation.hiddenCheck}` : ""} expected ${expectation.expected}`),
    };
  });
  if (values.json) {
    context.stdout.write(`${JSON.stringify({ type: "scenario-list", scenarios: entries })}\n`);
  } else {
    const lines: string[] = [];
    for (const entry of entries) {
      if (!("id" in entry)) {
        lines.push(`  (not a scenario) ${entry.path}: ${entry.error}`);
        continue;
      }
      lines.push(`${entry.id}${entry.valid ? "" : ` (refused: ${entry.error})`}  ${entry.path}`);
      lines.push(`  prompt: ${entry.prompt.length > 100 ? `${entry.prompt.slice(0, 99)}…` : entry.prompt}`);
      lines.push(`  faults: ${entry.faults.join("; ") || "none (an ordinary turn)"}`);
      if (entry.hiddenChecks.length > 0) lines.push(`  hidden checks: ${entry.hiddenChecks.join(", ")}`);
      for (const expectation of entry.expectations) lines.push(`  expect ${expectation}`);
    }
    lines.push(`${entries.filter((entry) => entry.valid).length} runnable scenario(s). Run some with: orvlet scenario run <folder> --only <id>[,<id>...]`, "");
    context.stdout.write(lines.join("\n"));
  }
  return 0;
}

export interface ScenarioCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
}

export async function runScenarioCommand(context: ScenarioCommandContext): Promise<number> {
  const fail = (message: string) => {
    context.stderr.write(`orvlet scenario: ${message}\n`);
    return 2;
  };
  const command = context.argv[0];
  if (command === "list" && !context.argv.includes("--help") && !context.argv.includes("-h")) return listScenarios(context, context.argv.slice(1), fail);
  if (command !== "run" || context.argv.includes("--help") || context.argv.includes("-h")) {
    context.stdout.write(USAGE);
    return command === "run" || command === "list" || command === "--help" || command === "-h" ? 0 : 2;
  }
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: context.argv.slice(1),
      allowPositionals: true,
      options: {
        fixture: { type: "string" },
        upstream: { type: "string" },
        "model-id": { type: "string" },
        out: { type: "string" },
        "out-dir": { type: "string" },
        only: { type: "string" },
        repeat: { type: "string" },
        compare: { type: "string" },
        timeout: { type: "string" },
        "keep-workspace": { type: "boolean" },
        json: { type: "boolean" },
      },
    }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const cwd = context.cwd();
  const at = (path: string) => (isAbsolute(path) ? path : resolve(cwd, path));
  if (positionals.length !== 1) return fail("name exactly one scenario file or folder.");
  if (!values.fixture || !values.upstream || !values["model-id"]) return fail("--fixture, --upstream and --model-id are required.");
  const timeoutSeconds = values.timeout === undefined ? 600 : Number(values.timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600) return fail("--timeout must be 10 to 3600 seconds.");
  const repeat = values.repeat === undefined ? 1 : Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) return fail("--repeat must be 1 to 10.");

  const target = at(positionals[0]!);
  let folder: boolean;
  try {
    folder = (await stat(target)).isDirectory();
  } catch (error) {
    return fail(`the scenario file could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  // The scenarios the user chose: one file, or the --only ids of a folder.
  let chosen: ScenarioRegression[];
  if (folder) {
    if (!values.only) return fail("with a folder, choose scenarios with --only <id>[,<id>...] or --only all (see orvlet scenario list).");
    if (values.out || values.compare || values["keep-workspace"]) return fail("--out, --compare and --keep-workspace apply to a single scenario file.");
    const files = await scenarioFiles(target);
    const valid = files.flatMap((file) => (file.scenario ? [file.scenario] : []));
    const ids = values.only === "all" ? valid.map((scenario) => scenario.id) : values.only.split(",").map((id) => id.trim()).filter(Boolean);
    if (new Set(ids).size !== ids.length) return fail("--only names a scenario twice.");
    chosen = [];
    for (const id of ids) {
      const matches = valid.filter((scenario) => scenario.id === id);
      if (matches.length !== 1) return fail(matches.length === 0 ? `no valid scenario with id ${id} in ${target}.` : `${matches.length} scenario files in ${target} use id ${id}.`);
      chosen.push(matches[0]!);
    }
    if (chosen.length === 0) return fail(`${target} holds no valid scenario.`);
  } else {
    if (values.only || values["out-dir"]) return fail("--only and --out-dir apply to a folder of scenarios.");
    if (repeat > 1 && (values.out || values.compare)) return fail("--repeat with --out or --compare needs a folder run.");
    let scenarioValue: unknown;
    try {
      scenarioValue = JSON.parse(await readFile(target, "utf8"));
    } catch (error) {
      return fail(`the scenario file could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = parseScenarioRegression(scenarioValue);
    if ("error" in parsed) return fail(`the scenario is invalid: ${parsed.error}`);
    chosen = [parsed.scenario];
  }
  for (const scenario of chosen) {
    const refusal = harnessRefusal(scenario);
    if (refusal) return fail(chosen.length > 1 ? `${scenario.id}: ${refusal}` : refusal);
  }
  let upstream: URL;
  try {
    upstream = loopbackUpstream(values.upstream);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  let earlier;
  if (values.compare) {
    try {
      earlier = await readScenarioReport(at(values.compare));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  const outDir = folder || repeat > 1 ? at(values["out-dir"] ?? "scenario-reports") : null;
  if (outDir) await mkdir(outDir, { recursive: true });
  const self = resolveSelfInvocation();
  const entry = self.prefixArgs.at(-1) ?? self.file;
  const toolRevision = `orvlet ${context.version} ${await sha256File(entry).catch(() => "unknown")}`;
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const summary: Array<{ id: string; repetition: number; report: string; verdict: string; passed: number; failed: number; unjudged: number; total: number }> = [];
  try {
    for (const scenario of chosen) {
      for (let repetition = 1; repetition <= repeat; repetition += 1) {
        if (abort.signal.aborted) break;
        const out = outDir ? join(outDir, `${scenario.id}-${repetition}-report.json`) : at(values.out ?? `${scenario.id}-scenario-report.json`);
        const report = await runScenario({
          scenario,
          fixture: at(values.fixture),
          upstream,
          modelId: values["model-id"],
          invocation: self,
          toolRevision,
          env: context.env,
          timeoutMs: timeoutSeconds * 1000,
          out,
          keepWorkspace: values["keep-workspace"] === true,
          signal: abort.signal,
          log: (line) => context.stderr.write(`${line}\n`),
        });
        const comparison = earlier ? compareScenarioReports(earlier, report) : undefined;
        const final = comparison ? { ...report, compare: comparison } : report;
        await writeFile(out, `${JSON.stringify(final, null, 2)}\n`);
        const { grade } = report;
        summary.push({ id: scenario.id, repetition, report: out, verdict: grade.verdict, passed: grade.passed, failed: grade.failed, unjudged: grade.unjudged, total: grade.total });
        if (values.json) {
          context.stdout.write(`${JSON.stringify({ type: "scenario-finished", ...(outDir ? { repetition } : {}), report: out, reportSha256: report.reportSha256, verdict: grade.verdict, total: grade.total, passed: grade.passed, failed: grade.failed, unjudged: grade.unjudged, ...(comparison ? { compare: comparison } : {}) })}\n`);
        } else {
          const lines = [`Scenario ${scenario.id}${outDir ? ` (run ${repetition} of ${repeat})` : ""}: ${grade.verdict} (${grade.passed} passed, ${grade.failed} failed, ${grade.unjudged} unjudged of ${grade.total}).`];
          for (const result of grade.results) lines.push(`  ${result.status.padEnd(8)} ${result.id}: ${result.check} expected ${result.expected}, observed ${result.observed ?? "nothing"}`);
          for (const fault of report.faults) lines.push(`  fault ${fault.kind}: ${fault.triggered ? fault.detail : "not triggered"}`);
          for (const check of report.hiddenChecks) lines.push(`  hidden check ${check.id}: ${check.passed === null ? `could not run (${check.error ?? "unknown"})` : check.passed ? "passed" : `failed (exit ${check.exitCode ?? "none"}${check.timedOut ? ", timed out" : ""})`}`);
          for (const note of report.notes) lines.push(`  note: ${note}`);
          if (comparison) lines.push(`  compared with ${values.compare}: ${comparison.sameRevisions ? "same revisions" : `revisions differ (${comparison.revisionDifferences.join(", ")})`}; verdict ${comparison.verdict.before} → ${comparison.verdict.after}`);
          lines.push(`  ${report.evidence}`, `Report: ${out}`, "");
          context.stdout.write(lines.join("\n"));
        }
      }
    }
    if (outDir) {
      // Every chosen run stays in the denominator, whatever its verdict.
      const suite = { format: "orvlet.scenario-suite", version: 1, createdAt: new Date().toISOString(), modelId: values["model-id"], toolRevision, repeat, runs: summary, interrupted: abort.signal.aborted };
      await writeFile(join(outDir, "suite.json"), `${JSON.stringify(suite, null, 2)}\n`);
      const passedRuns = summary.filter((run) => run.verdict === "pass").length;
      if (values.json) context.stdout.write(`${JSON.stringify({ type: "scenario-suite-finished", suite: join(outDir, "suite.json"), runs: summary.length, passed: passedRuns })}\n`);
      else context.stdout.write(`Suite: ${passedRuns} of ${summary.length} run(s) passed every expectation. ${join(outDir, "suite.json")}\n`);
    }
    return summary.length > 0 && !abort.signal.aborted && summary.every((run) => run.verdict === "pass") ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
