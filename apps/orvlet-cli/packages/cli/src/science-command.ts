// `orvlet science` (specs/science-workflows-row1488.md): lock, run and verify a reproducible
// scientific workflow in a project. A light command: local files and the user's own tools only, no
// agent runtime, no network (steps run in the command sandbox with network off).
import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CLI_VERSION } from "./cli-version.js";
import { lockWorkflow, resolveRunFolder, runWorkflow, verifyRun, type ScienceRunnerOptions } from "./science/runner.js";
import { normalizeSciencePath, ScienceError } from "./science/workflow.js";

const USAGE = `Usage:
  orvlet science lock <workflow.json> [--cwd <project>]
  orvlet science run <workflow.json> [--cwd <project>] [--json]
  orvlet science verify <run-id|run-folder> [--cwd <project>] [--json]

A workflow runs Lean proofs, Python analyses, FASTA sequence operations and BibTeX searches with
inputs and tool versions locked. Each run writes .orvlet/science/runs/<run>/manifest.json with the
hash of every artifact and the result of every evaluation case; verify re-runs it and compares.
Steps run in the command sandbox with network off. Nothing is downloaded.
`;

export interface ScienceCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Tests replace the runner options (sandbox detection). */
  runner?: Partial<ScienceRunnerOptions>;
}

export async function runScienceCommand(context: ScienceCommandContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      options: { cwd: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const [action, target] = parsed.positionals;
  if (parsed.values.help || !action) {
    context.stdout.write(USAGE);
    return action || parsed.values.help ? 0 : 1;
  }
  if (!target || !["lock", "run", "verify"].includes(action)) {
    context.stderr.write(USAGE);
    return 1;
  }
  try {
    const projectRoot = await realpath(resolve(context.cwd, parsed.values.cwd ?? "."));
    const options: ScienceRunnerOptions = { projectRoot, env: context.env, orvletVersion: CLI_VERSION, ...context.runner };
    const asProjectPath = async (value: string) => {
      const absolute = resolve(context.cwd, value);
      const path = normalizeSciencePath(relative(projectRoot, absolute).split("\\").join("/"));
      if (!path) throw new ScienceError("The workflow file must be inside the project.");
      return path;
    };
    if (action === "lock") {
      const { lockPath, lock } = await lockWorkflow(options, await asProjectPath(target));
      if (parsed.values.json) context.stdout.write(`${JSON.stringify({ lockPath, lock }, null, 2)}\n`);
      else {
        context.stdout.write(`Locked ${Object.keys(lock.inputs).length} inputs in ${lockPath}.\n`);
        if (lock.environment.lean) context.stdout.write(`Lean: ${lock.environment.lean.toolchain} (${lock.environment.lean.version})\n`);
        if (lock.environment.python) {
          const packages = Object.entries(lock.environment.python.packages).map(([name, version]) => `${name} ${version}`);
          context.stdout.write(`Python: ${lock.environment.python.version}${packages.length ? `; ${packages.join(", ")}` : ""}\n`);
        }
      }
      return 0;
    }
    if (action === "run") {
      const { runFolder, manifest } = await runWorkflow(options, await asProjectPath(target));
      if (parsed.values.json) context.stdout.write(`${JSON.stringify({ runFolder, manifest }, null, 2)}\n`);
      else {
        context.stdout.write(`Run ${manifest.runId}: ${manifest.passed ? "every step passed" : "some steps failed"}.\n`);
        for (const step of manifest.steps) {
          const failed = step.cases.filter((result) => !result.passed);
          context.stdout.write(
            `  ${step.passed ? "pass" : "FAIL"} ${step.id} (${step.tool})${step.error ? `: ${step.error}` : failed.length ? `: ${failed.map((result) => result.detail).join("; ")}` : ""}\n`,
          );
        }
        context.stdout.write(`Manifest: ${relative(projectRoot, runFolder)}/manifest.json\n`);
      }
      return manifest.passed ? 0 : 2;
    }
    const { report } = await verifyRun(options, resolveRunFolder(projectRoot, target));
    if (parsed.values.json) context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      context.stdout.write(report.reproduced ? `Run ${report.runId} reproduced (re-run ${report.verifiedBy}).\n` : `Run ${report.runId} was NOT reproduced (re-run ${report.verifiedBy}):\n`);
      for (const difference of report.differences) context.stdout.write(`  ${difference.step}: ${difference.file} differs\n`);
    }
    return report.reproduced ? 0 : 3;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
