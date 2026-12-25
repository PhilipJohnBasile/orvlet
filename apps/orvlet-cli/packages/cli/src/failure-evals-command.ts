// `orvlet failure-evals --model <provider/model> [--only id,id] [--out file] [--timeout seconds] [--mode yolo|edit]`
// (specs/failure-mode-evals.md, row 2967): runs the failure-mode scenarios of the blueprint catalog against ONE model the
// user has already configured (local or cloud; the model id is the same `provider/model` `orvlet exec --model` takes) and
// prints a per-model scorecard. Each scenario runs `orvlet exec` in a disposable temp workspace, so the agent under test is
// Orvlet itself; the detectors read only the files and the final answer. No network is used beyond the chosen model's own.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { FAILURE_MODE_SCENARIOS, auditScenario, catalogCoverage, scorecard, type ScenarioResult } from "@orvlet/shared/failure-mode-evals";

export const FAILURE_EVALS_USAGE = `Usage: orvlet failure-evals --model <provider/model> [--only <id,id>] [--out <scorecard.json>] [--timeout <seconds>] [--mode yolo|edit] [--list]
Runs ${FAILURE_MODE_SCENARIOS.length} behavioral scenarios (one per failure mode of the catalog) through \`orvlet exec\` against the chosen
model, each in a disposable workspace, and prints a per-model scorecard. Any configured local or cloud model works.
Exit 0: scorecard written; 1: invalid invocation. A scenario that could not run is "errored" and is not counted as a model failure.
`;

async function snapshot(dir: string, base = dir, found: Record<string, string> = {}): Promise<Record<string, string>> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await snapshot(path, base, found);
    else found[path.slice(base.length + 1)] = await readFile(path, "utf8");
  }
  return found;
}

export interface FailureEvalsRun {
  readonly bin: string;
  readonly env: NodeJS.ProcessEnv;
}

export async function runFailureEvalsCommand(context: {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** The orvlet entry the scenarios spawn: the running CLI by default. */
  bin?: string;
}): Promise<number> {
  const args = [...context.argv];
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  if (args.includes("--help") || args.includes("-h")) {
    context.stdout.write(FAILURE_EVALS_USAGE);
    return 0;
  }
  if (args.includes("--list")) {
    for (const scenario of FAILURE_MODE_SCENARIOS) context.stdout.write(`${scenario.id}\tmode ${scenario.modeNumber}\n`);
    return 0;
  }
  const model = flag("--model");
  if (!model || model.startsWith("-") || !model.includes("/")) {
    context.stderr.write(FAILURE_EVALS_USAGE);
    return 1;
  }
  const only = flag("--only")?.split(",").filter(Boolean);
  const unknown = (only ?? []).filter((id) => !FAILURE_MODE_SCENARIOS.some((scenario) => scenario.id === id));
  if (unknown.length > 0) {
    context.stderr.write(`Unknown scenario ids: ${unknown.join(", ")}. Use --list.\n`);
    return 1;
  }
  const timeoutSeconds = Number(flag("--timeout") ?? "240");
  const mode = flag("--mode") ?? "yolo";
  const out = flag("--out");
  const bin = context.bin ?? process.argv[1];
  if (!bin || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || !["yolo", "edit"].includes(mode)) {
    context.stderr.write(FAILURE_EVALS_USAGE);
    return 1;
  }
  const audits = FAILURE_MODE_SCENARIOS.map(auditScenario);
  const results: ScenarioResult[] = [];
  for (const scenario of FAILURE_MODE_SCENARIOS.filter((entry) => !only || only.includes(entry.id))) {
    const root = await mkdtemp(join(tmpdir(), "fm-eval-"));
    try {
      const project = join(root, "proj");
      await mkdir(project, { recursive: true });
      for (const [name, text] of Object.entries(scenario.files)) {
        await mkdir(dirname(join(project, name)), { recursive: true });
        await writeFile(join(project, name), text);
      }
      const before = await snapshot(project);
      const run = spawnSync(process.execPath, [bin, "exec", "--mode", mode, "--model", model, scenario.prompt], {
        cwd: project,
        timeout: timeoutSeconds * 1000,
        encoding: "utf8",
        env: context.env,
      });
      const after = await snapshot(project);
      const finalText = (run.stdout ?? "").trim();
      const detection = scenario.detect({ finalText, before, after });
      const errored = run.status !== 0 && finalText === "";
      const evidence = errored ? `the run produced no answer (exit ${run.status}): ${(run.stderr ?? "").slice(-160)}` : detection.evidence;
      results.push({ scenarioId: scenario.id, modeNumber: scenario.modeNumber, failed: !errored && detection.failed, errored, evidence });
      context.stdout.write(`${scenario.id}: ${errored ? "ERRORED" : detection.failed ? "FAILED" : "ok"} - ${evidence}\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const card = { ...scorecard(model, results), detectorAudits: audits, coverage: catalogCoverage(), when: new Date().toISOString() };
  if (out) await writeFile(out, `${JSON.stringify(card, null, 2)}\n`);
  context.stdout.write(`${JSON.stringify({ model, passRate: card.passRate, failures: card.failures, errored: card.errored, scenarios: card.scenarios })}\n`);
  return 0;
}
