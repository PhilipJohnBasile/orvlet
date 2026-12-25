/* eslint-disable max-lines -- one headless eval command: parse, run and render stay beside their options. */
// `orvlet eval` (specs/evaluations.md): runs the project's evaluation cases headless against one or
// more models, prints a table (or JSON lines for the Local Host) and exits 0 only when every
// result passed. Usage and configuration errors exit 2.
/* eslint-disable max-lines -- The CLI command keeps its parsers, runners and table formatting in one file. */
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { resolveSelfInvocation } from "./self-invocation.js";
import {
  EVALUATION_SUITES,
  evaluationSuiteFileName,
  findEvaluationSuite,
  renderEvaluationSuiteYaml,
} from "@orvlet/shared/evaluation-suites";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { EvaluationJsonLine, EvaluationResult } from "@orvlet/shared/evaluations";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { BootstrapModule, RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";
import {
  createEvaluationWorktreeRoot,
  createEvaluationSkillSnapshot,
  evaluationSkillComparisonProfileError,
  formatEvaluationComparison,
  pinEvaluationFixtures,
} from "./eval-comparison.js";
import { createEvaluationPluginSnapshot, evaluationPluginComparisonUsageError, evaluationPluginComparisonProfileError, requirePreparedPluginArgs, runEvaluationPluginComparison } from "./eval-plugin-comparison.js";
import { prepareCliRuntimeEnv } from "./env.js";
import { formatEvaluationTable } from "./eval-format.js";
import { evaluationExperimentUsageError, startEvaluationExperiment } from "./eval-experiment-entry.js";
import { runLaraCommand } from "./eval-lara.js";
import { runTraceReviewCommand } from "./eval-review.js";
import { runBenchCommandIfRequested } from "./eval-injection.js";

const USAGE = `Usage: orvlet eval [--case <name>]... [--model <provider>/<model>]... [--parallel] [--json] [--list] [--cwd <dir>] [--restricted]
       orvlet eval --compare-skill <dir> [--case <name>]... [--model <provider>/<model>]... [--parallel] [--cwd <dir>] [--restricted]
       orvlet eval --compare-plugin <name@marketplace> [--case <name>]... [--model <provider>/<model>]... [--parallel] [--cwd <dir>]
       orvlet eval --experiment <file.json> [--out <report.json>] [--rerun <report.json>] [--json] [--cwd <dir>] [--restricted]
       orvlet eval --experiment <file.json> --grade <report.json> [--labels <labels.jsonl>] [--out <file>] [--json]
       orvlet eval --review <review.json> [--labels <labels.jsonl>] [--out <report.json>] [--json]
       orvlet eval --lara <fixture.json> [--budget <fraction>]... [--seeds <n>] [--out <report.json>] [--json]
       orvlet eval --policy-compliance <input.json> [--out <report.json>] [--json] [--cwd <dir>]
       orvlet eval --injection-bench | --multi-turn-bench | --delegation-bench | --tool-profile-bench --tool-profile-endpoint <http://127.0.0.1:PORT/v1> [--tool-profile-model <id>] [--tool-profile-apply] [--out <report.json>] [--json] [--cwd <dir>]
       orvlet eval --tool-protocol --url <http://127.0.0.1:PORT/v1> --model <id> [--key-env <ENV_VAR>] [--output <scorecard.json>] [--timeout-ms <ms>] [--json] [--cwd <dir>]
       orvlet eval --shootout --shootout-endpoint <name=http://127.0.0.1:PORT/v1[#model]>... [--shootout-repo <dir>] [--shootout-task <id>]... [--out <report.json>]
       orvlet eval --skill-scenario <file.json|bundled> [--case <name>]... [--model <provider>/<model>] [--out <report.json>] [--json] [--cwd <dir>]
       orvlet eval --list-suites
       orvlet eval --add-suite <id> [--cwd <dir>]

Runs the evaluation cases in evals/*.yaml and .orvlet/evals/*.yaml, each in a fresh Git worktree.
--add-suite writes a bundled benchmark suite to .orvlet/evals/<id>.yaml (never overwriting a file).
--restricted runs every case in restricted mode (no shell, code, network or device tools; no asks).
--experiment compares a baseline and a candidate prompt condition on held-out cases and writes a report.
--review applies deterministic detectors to recorded transcripts (benign and seeded restriction bypass).
--lara runs the calibrated active-labelling budget protocol on a committed judge-probability fixture (specs/lara-label-budget.md).
--policy-compliance scores patches against AGENTS.md rules and reports the violation rate (specs/policy-compliance-eval.md).
--skill-scenario runs a scenario file or the bundled skill scenarios through the real agent with a persona answering questions, and scores them only on deterministic signals (specs/skill-scenario-eval.md).
Exit code: 0 when every result passed, 1 when any did not, 2 for a usage or configuration error.`;

const EXIT_ALL_PASSED = 0;
const EXIT_NOT_ALL_PASSED = 1;
const EXIT_USAGE = 2;

/** How to start this same CLI again for the headless agent runs. */
export { resolveSelfInvocation };

export { formatEvaluationTable };

export async function runEvalCommand(
  ctx: RunContext,
  argv: readonly string[],
  deps: RunDependencies,
): Promise<number> {
  let values: {
    case?: string[];
    model?: string[];
    parallel?: boolean;
    json?: boolean;
    list?: boolean;
    cwd?: string;
    "run-id"?: string;
    "compare-skill"?: string;
    "compare-plugin"?: string;
    "add-suite"?: string;
    "list-suites"?: boolean;
    experiment?: string;
    review?: string;
    lara?: string; budget?: string[]; seeds?: string;
    "policy-compliance"?: string; "injection-bench"?: boolean; "injection-reviewer-endpoint"?: string; "injection-reviewer-model"?: string; "multi-turn-bench"?: boolean; "delegation-bench"?: boolean; "tool-profile-bench"?: boolean; "tool-profile-apply"?: boolean; "tool-profile-endpoint"?: string; "tool-profile-model"?: string; "tool-protocol"?: boolean; url?: string; "key-env"?: string; output?: string; "timeout-ms"?: string; shootout?: boolean; "shootout-endpoint"?: string[]; "shootout-repo"?: string; "shootout-task"?: string[]; "route-learn"?: boolean; "skill-scenario"?: string;
    out?: string;
    rerun?: string;
    grade?: string;
    labels?: string;
    restricted?: boolean; help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        case: { type: "string", multiple: true },
        model: { type: "string", multiple: true },
        parallel: { type: "boolean" },
        json: { type: "boolean" },
        list: { type: "boolean" },
        cwd: { type: "string" },
        "run-id": { type: "string" },
        "compare-skill": { type: "string" },
        "compare-plugin": { type: "string" },
        "add-suite": { type: "string" },
        "list-suites": { type: "boolean" },
        experiment: { type: "string" },
        review: { type: "string" },
        lara: { type: "string" },
        budget: { type: "string", multiple: true },
        seeds: { type: "string" },
        "policy-compliance": { type: "string" }, "injection-bench": { type: "boolean" }, "injection-reviewer-endpoint": { type: "string" }, "injection-reviewer-model": { type: "string" }, "multi-turn-bench": { type: "boolean" }, "delegation-bench": { type: "boolean" }, "tool-profile-bench": { type: "boolean" }, "tool-profile-apply": { type: "boolean" }, "tool-profile-endpoint": { type: "string" }, "tool-profile-model": { type: "string" }, "tool-protocol": { type: "boolean" }, url: { type: "string" }, "key-env": { type: "string" }, output: { type: "string" }, "timeout-ms": { type: "string" }, shootout: { type: "boolean" }, "shootout-endpoint": { type: "string", multiple: true }, "shootout-repo": { type: "string" }, "shootout-task": { type: "string", multiple: true }, "route-learn": { type: "boolean" }, "skill-scenario": { type: "string" },
        out: { type: "string" },
        rerun: { type: "string" },
        grade: { type: "string" },
        labels: { type: "string" },
        restricted: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (values.help) {
    ctx.stdout.write(`${USAGE}\n`);
    return EXIT_ALL_PASSED;
  }
  const writeLine = (line: EvaluationJsonLine) => ctx.stdout.write(`${JSON.stringify(line)}\n`);
  const fail = (message: string): number => {
    ctx.stderr.write(`Error: ${message}\n`);
    return EXIT_USAGE;
  };

  const bench = await runBenchCommandIfRequested(ctx, values, deps, fail);
  if (bench !== undefined) return bench;
  const experimentUsage = evaluationExperimentUsageError(values);
  if (experimentUsage) return fail(experimentUsage);

  const pluginUsageError = evaluationPluginComparisonUsageError(values, deps);
  if (pluginUsageError) return fail(pluginUsageError);

  if (
    values["compare-skill"] !== undefined &&
    (values.json || values.list || values["add-suite"] !== undefined || values["list-suites"])
  ) {
    return fail("--compare-skill cannot be combined with --json, --list, --add-suite or --list-suites.");
  }

  if (values["list-suites"]) {
    for (const suite of EVALUATION_SUITES) {
      ctx.stdout.write(`${suite.id}\t${suite.title}: ${suite.description}\n`);
    }
    return EXIT_ALL_PASSED;
  }
  const runId = values["run-id"];
  if (runId !== undefined && !/^[A-Za-z0-9_-]{1,80}$/u.test(runId)) {
    return fail("--run-id may only contain letters, digits, '_' and '-'.");
  }
  const env = prepareCliRuntimeEnv(deps.env ?? process.env);
  let workingDirectory: string;
  try {
    workingDirectory = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (values.review !== undefined) {
    const { review, labels, out } = values;
    return runTraceReviewCommand({ ctx, cwd: workingDirectory, review, json: values.json === true, ...(labels ? { labels } : {}), ...(out ? { out } : {}) });
  }
  if (values.lara !== undefined) {
    const { lara, budget, seeds, out } = values;
    return runLaraCommand({ ctx, cwd: workingDirectory, lara, json: values.json === true, ...(budget ? { budgets: budget } : {}), ...(seeds ? { seeds } : {}), ...(out ? { out } : {}) });
  }
  const bootstrap = await loadBootstrapModule();
  const topLevel = await bootstrap.runGit(workingDirectory, ["rev-parse", "--show-toplevel"]);
  if (topLevel.code !== 0) return fail(`${workingDirectory} is not in a Git repository.`);
  const projectRoot = topLevel.stdout.trim();

  const suiteId = values["add-suite"];
  if (suiteId !== undefined) {
    const suite = findEvaluationSuite(suiteId);
    if (!suite) {
      return fail(`Unknown suite: ${suiteId}. Suites: ${EVALUATION_SUITES.map((entry) => entry.id).join(", ")}.`);
    }
    const folder = join(projectRoot, ".orvlet", "evals");
    const file = join(folder, evaluationSuiteFileName(suite));
    // A symlinked .orvlet or .orvlet/evals may only point inside the project: nothing is created
    // or written outside it.
    const outside = await suiteFolderOutsideProject(projectRoot);
    if (outside) return fail(`${outside} is a symbolic link that points outside the project; the suite was not added.`);
    await mkdir(folder, { recursive: true });
    if (await suiteFolderOutsideProject(projectRoot)) return fail(`${folder} is outside the project; the suite was not added.`);
    try {
      // "wx": never replace a file the user may have edited.
      await writeFile(file, renderEvaluationSuiteYaml(suite), { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(`${file} already exists.`);
      throw error;
    }
    ctx.stdout.write(`${file}\n`);
    return EXIT_ALL_PASSED;
  }
  const discovery = await bootstrap.discoverEvaluationCases(projectRoot);
  if (values.list) {
    if (values.json) {
      writeLine({ type: "cases", cases: discovery.cases, problems: discovery.problems });
    } else {
      for (const entry of discovery.cases) ctx.stdout.write(`${entry.name}\t${entry.file}\n`);
      for (const problem of discovery.problems) ctx.stderr.write(`${problem.file}: ${problem.message}\n`);
    }
    return EXIT_ALL_PASSED;
  }
  for (const problem of discovery.problems) ctx.stderr.write(`${problem.file}: ${problem.message}\n`);
  if (values.experiment !== undefined) {
    return startEvaluationExperiment({
      ctx, bootstrap, env, projectRoot, cwd: workingDirectory, cases: discovery.cases, values, deps,
      agentArgs: evaluationAgentArgs,
    });
  }
  const requestedCases = values.case ?? [];
  const unknown = requestedCases.filter((name) => !discovery.cases.some((entry) => entry.name === name));
  if (unknown.length > 0) return fail(`Unknown case: ${unknown.join(", ")}.`);
  const cases =
    requestedCases.length > 0
      ? discovery.cases.filter((entry) => requestedCases.includes(entry.name))
      : discovery.cases;
  if (cases.length === 0) {
    return fail("No evaluation cases. Add them to evals/*.yaml or .orvlet/evals/*.yaml.");
  }
  // Restricted mode (specs/headless-cli.md): a case mode is build, edit or plan, never Full access.
  const restricted = values.restricted === true;

  const registryRuntime = await bootstrap.startProcessProviderRegistryRuntime(env);
  let models;
  try {
    models = bootstrap.resolveEvaluationModels({
      requested: values.model ?? [],
      configuredDefault: registryRuntime.configuredDefaultModelSelection ?? null,
      registry: registryRuntime.runtime.registryService,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    registryRuntime.dispose();
  }

  if (values["compare-plugin"] !== undefined) {
    const profileError = evaluationPluginComparisonProfileError(models, cases);
    if (profileError) return fail(profileError);
  } else if (values["compare-skill"] !== undefined) {
    const profileError = evaluationSkillComparisonProfileError(models, cases);
    if (profileError) return fail(profileError);
  }

  const self = resolveSelfInvocation();
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let skillSnapshot: Awaited<ReturnType<typeof createEvaluationSkillSnapshot>> | null = null;
  let pluginSnapshot: Awaited<ReturnType<typeof createEvaluationPluginSnapshot>> | null = null;
  const pluginArgs = new Map<string, readonly string[]>();
  try {
    let runCases = cases;
    if (values["compare-plugin"] !== undefined) {
      const pinned = await pinEvaluationFixtures(projectRoot, cases, bootstrap.runGit);
      if ("error" in pinned) return fail(pinned.error);
      runCases = pinned.cases;
      try {
        pluginSnapshot = await createEvaluationPluginSnapshot({
          bootstrap, pluginId: values["compare-plugin"], workingDirectory: projectRoot, env,
        });
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    const compareSkill = values["compare-skill"];
    if (compareSkill !== undefined) {
      const pinned = await pinEvaluationFixtures(projectRoot, cases, bootstrap.runGit);
      if ("error" in pinned) return fail(pinned.error);
      runCases = pinned.cases;
      try {
        skillSnapshot = await createEvaluationSkillSnapshot({
          sourceDirectory: resolve(projectRoot, compareSkill),
          env,
          ...(deps.projectConfigPath ? { projectConfigPath: deps.projectConfigPath } : {}),
          ...(deps.userConfigPath ? { userConfigPath: deps.userConfigPath } : {}),
          skipUserConfig: restricted || deps.skipUserConfig === true,
          skipProjectConfig: restricted,
          listSkills: (options) => bootstrap.listOrvletSkills(options),
        });
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    const runPhase = async (options: {
      label?: string;
      runId?: string;
      prepareWorktree?: NonNullable<Parameters<BootstrapModule["runEvaluation"]>[0]["prepareWorktree"]>;
    }) => {
      const storageRoot = bootstrap.resolveCliStorageRoot(env, {
        skipUserConfig: restricted || deps.skipUserConfig === true,
        skipProjectConfig: restricted,
      });
      const worktreeRoot = await createEvaluationWorktreeRoot(storageRoot);
      try {
        return await bootstrap.runEvaluation({
          projectRoot,
          cases: runCases,
          models,
          parallel: values.parallel === true,
          ...(options.runId ? { runId: options.runId } : {}),
          storageRoot,
          worktreeRoot,
          env,
          signal: abort.signal,
          buildAgentCommand: ({ evaluationCase, model, cwd }) => ({
            file: self.file,
            args: [...self.prefixArgs, ...evaluationAgentArgs({ evaluationCase, model, cwd, restricted }), ...requirePreparedPluginArgs(cwd, pluginSnapshot !== null, pluginArgs)],
            env: { ...env, ...self.env },
          }),
          ...(options.prepareWorktree ? { prepareWorktree: options.prepareWorktree } : {}),
          onLine: (line) => {
            if (values.json) writeLine(line);
            else if (line.type === "case-started") {
              const label = options.label ? `${options.label}: ` : "";
              ctx.stderr.write(`${label}Running ${line.caseName} with ${line.model}…\n`);
            }
          },
        });
      } finally {
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    if (pluginSnapshot) {
      const comparison = await runEvaluationPluginComparison({
        snapshot: pluginSnapshot, runPhase, pluginArgs, abort,
        caseNames: runCases.map((entry) => entry.name), models,
        derivedRunId: (suffix) => derivedRunId(runId, suffix),
        writeReport: (report) => ctx.stdout.write(report),
        writeIdentity: (identity) => ctx.stderr.write(identity),
      });
      if (comparison.error) return fail(comparison.error);
      return comparison.passed ? EXIT_ALL_PASSED : EXIT_NOT_ALL_PASSED;
    }

    if (!skillSnapshot) {
      const outcome = await runPhase({ runId });
      if (!values.json) ctx.stdout.write(formatEvaluationTable(outcome.results));
      return outcome.results.length > 0 && outcome.results.every((result) => result.status === "passed")
        ? EXIT_ALL_PASSED
        : EXIT_NOT_ALL_PASSED;
    }

    let preparationError: string | null = null;
    const treatment = await runPhase({
      label: `With ${skillSnapshot.name}`,
      runId: derivedRunId(runId, "_with_skill"),
      prepareWorktree: async ({ cwd }) => {
        try {
          await skillSnapshot!.prepareWorktree(cwd);
        } catch (error) {
          preparationError = error instanceof Error ? error.message : String(error);
          abort.abort();
          throw error;
        }
      },
    });
    if (preparationError) return fail(preparationError);

    const baseline = abort.signal.aborted
      ? { results: [] as EvaluationResult[] }
      : await runPhase({ label: "Without skill", runId: derivedRunId(runId, "_baseline") });
    ctx.stdout.write(
      formatEvaluationComparison({
        skillName: skillSnapshot.name,
        caseNames: runCases.map((entry) => entry.name),
        models: models.map((model) => model.id),
        baselineResults: baseline.results,
        treatmentResults: treatment.results,
      }),
    );
    const allResults = [...baseline.results, ...treatment.results];
    return allResults.length > 0 && allResults.every((result) => result.status === "passed")
      ? EXIT_ALL_PASSED
      : EXIT_NOT_ALL_PASSED;
  } finally {
    await pluginSnapshot?.dispose();
    await skillSnapshot?.dispose();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

function derivedRunId(runId: string | undefined, suffix: "_with_skill" | "_with_plugin" | "_baseline"): string | undefined {
  return runId ? `${runId.slice(0, 80 - suffix.length)}${suffix}` : undefined;
}

/**
 * Arguments of the headless agent run of one case. The prompt is passed as `--prompt=<text>`, one
 * argument, so a prompt that starts with `-` is never read as an option (specs/evaluations.md).
 */
export function evaluationAgentArgs(input: {
  evaluationCase: { prompt: string; mode?: string; agentProfile?: string };
  model: { id: string };
  cwd: string;
  restricted?: boolean;
}): string[] {
  return [
    `--prompt=${input.evaluationCase.prompt}`,
    "--cwd",
    input.cwd,
    "--model",
    input.model.id,
    "--mode",
    input.evaluationCase.mode ?? "edit",
    "--output-format",
    "stream-json",
    ...(input.evaluationCase.agentProfile
      ? ["--agent-profile", input.evaluationCase.agentProfile]
      : []),
    ...(input.restricted ? ["--restricted"] : []),
  ];
}

/** The first of .orvlet and .orvlet/evals that resolves outside the project, or null. */
async function suiteFolderOutsideProject(projectRoot: string): Promise<string | null> {
  const root = await realpath(projectRoot);
  for (const path of [join(projectRoot, ".orvlet"), join(projectRoot, ".orvlet", "evals")]) {
    try {
      await lstat(path);
    } catch {
      return null; // Missing: mkdir creates it as a plain folder inside the project.
    }
    const resolved = await realpath(path).catch(() => null);
    if (!resolved || (resolved !== root && !resolved.startsWith(`${root}${sep}`))) return path;
  }
  return null;
}
