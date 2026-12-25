// `orvlet improve` (specs/reviewed-agent-improvement.md): reviewed agent improvement from an
// approved correction. Exit 0 on success, 1 when a completed evaluation did not pass its gate, 2 for
// usage, integrity and refusal errors.
import { rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "../bootstrap-loader.js";
import type { BootstrapModule, RunDependencies } from "../cli-types.js";
import { resolveCliCwd } from "../cwd.js";
import { prepareCliRuntimeEnv } from "../env.js";
import { evaluationAgentArgs } from "../eval-command.js";
import { createEvaluationWorktreeRoot } from "../eval-comparison.js";
import { resolveSelfInvocation } from "../self-invocation.js";
import { adoptableEvaluation, adoptImprovement, rollbackImprovement } from "./improvement-adoption.js";
import { evaluateImprovement, type RunImprovementCondition } from "./improvement-evaluate.js";
import { formatImprovementEvaluation } from "./improvement-gate.js";
import { proposeImprovement, type ImprovementProjectDeps } from "./improvement-propose.js";
import { listImprovementIds, loadImprovement, type LoadedImprovement } from "./improvement-store.js";

const USAGE = `Usage: orvlet improve propose --feedback <file.json> [--cwd <dir>]
       orvlet improve evaluate <id> [--model <provider>/<model>]... [--restricted] [--cwd <dir>]
       orvlet improve adopt <id> --approve --reviewer <name> [--cwd <dir>]
       orvlet improve rollback <id> --reviewer <name> [--cwd <dir>]
       orvlet improve show <id> [--json] [--cwd <dir>]
       orvlet improve list [--cwd <dir>]

Turns an approved correction into a versioned regression case and an append-only instruction change,
compares the unchanged baseline with the candidate on held-out evaluation cases, and adopts or rolls
back the change only when you say so. Nothing is committed, pushed or published.
Exit code: 0 success, 1 the evaluation gate did not pass, 2 a usage, integrity or refusal error.`;

const EXIT_OK = 0;
const EXIT_GATE_FAILED = 1;
const EXIT_USAGE = 2;

type Values = {
  feedback?: string; model?: string[]; restricted?: boolean; approve?: boolean; reviewer?: string;
  json?: boolean; cwd?: string; help?: boolean;
};

function describe(improvement: LoadedImprovement): string {
  const latest = improvement.evaluations.at(-1);
  const gate = latest ? (latest.gate.passed ? "passed" : "not passed") : "not evaluated";
  return `${improvement.id}\t${improvement.status}\t${improvement.proposal.target}\tgate ${gate}\t${improvement.feedback.title}`;
}

export async function runImproveCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      options: {
        feedback: { type: "string" }, model: { type: "string", multiple: true }, restricted: { type: "boolean" },
        approve: { type: "boolean" }, reviewer: { type: "string" }, json: { type: "boolean" }, cwd: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (values.help || positionals.length === 0) {
    (values.help ? ctx.stdout : ctx.stderr).write(`${USAGE}\n`);
    return values.help ? EXIT_OK : EXIT_USAGE;
  }
  const fail = (message: string): number => {
    ctx.stderr.write(`Error: ${message}\n`);
    return EXIT_USAGE;
  };
  const [subcommand, id, ...extra] = positionals;
  const needsId = subcommand !== "propose" && subcommand !== "list";
  if (!["propose", "evaluate", "adopt", "rollback", "show", "list"].includes(subcommand!)) return fail(`Unknown subcommand: ${subcommand}.`);
  if (extra.length > 0 || (needsId ? id === undefined : id !== undefined)) return fail(`Wrong arguments for ${subcommand}.\n\n${USAGE}`);
  const reviewer = values.reviewer?.trim();
  if ((subcommand === "adopt" || subcommand === "rollback") && !reviewer) return fail(`${subcommand} needs --reviewer <name>.`);

  const env = prepareCliRuntimeEnv(deps.env ?? process.env);
  let workingDirectory: string;
  try {
    workingDirectory = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const bootstrap = await loadBootstrapModule();
  const topLevel = await bootstrap.runGit(workingDirectory, ["rev-parse", "--show-toplevel"]);
  if (topLevel.code !== 0) return fail(`${workingDirectory} is not in a Git repository.`);
  const projectRoot = topLevel.stdout.trim();
  // The private chain head never follows a project-provided storage setting.
  const storageRoot = bootstrap.resolveCliStorageRoot(env, { skipUserConfig: deps.skipUserConfig === true, skipProjectConfig: true });
  const projectDeps: ImprovementProjectDeps = { runGit: bootstrap.runGit, discoverCases: bootstrap.discoverEvaluationCases };

  try {
    if (subcommand === "propose") {
      if (!values.feedback) return fail("propose needs --feedback <file.json>.");
      const result = await proposeImprovement({ projectRoot, storageRoot, feedbackPath: values.feedback, workingDirectory, deps: projectDeps });
      ctx.stdout.write(`Proposed ${result.id} (${result.directory})\nRegression case: ${result.regressionCaseName}\n\n${result.diff}`);
      return EXIT_OK;
    }
    if (subcommand === "list") {
      for (const entry of await listImprovementIds(projectRoot)) {
        try {
          ctx.stdout.write(`${describe(await loadImprovement({ projectRoot, storageRoot, id: entry }))}\n`);
        } catch (error) {
          ctx.stdout.write(`${entry}\tinvalid\t${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
      return EXIT_OK;
    }
    const improvement = await loadImprovement({ projectRoot, storageRoot, id: id! });
    if (subcommand === "show") {
      if (values.json) {
        const { base: _base, candidate: _candidate, ...rest } = improvement;
        ctx.stdout.write(`${JSON.stringify(rest, null, 2)}\n`);
      } else {
        ctx.stdout.write(`${describe(improvement)}\n\nCorrection by ${improvement.feedback.reviewer}: ${improvement.feedback.correction}\n\n${improvement.diff}\n`);
        for (const evaluation of improvement.evaluations) ctx.stdout.write(formatImprovementEvaluation(evaluation, improvement.proposal.regressionCaseName));
        for (const event of improvement.chain) ctx.stdout.write(`${event.sequence}\t${event.at}\t${event.type}\t${event.actor ?? "-"}\n`);
      }
      return EXIT_OK;
    }
    if (subcommand === "adopt") {
      if (!values.approve) {
        const evaluation = adoptableEvaluation(improvement);
        ctx.stdout.write(`${improvement.diff}\nLatest gate: ${evaluation ? "passed" : "not passed or not evaluated"}.\n`);
        return fail("Nothing was adopted. Review the change above and run adopt again with --approve.");
      }
      const result = await adoptImprovement({ improvement, storageRoot, reviewer: reviewer! });
      ctx.stdout.write(`Adopted ${improvement.id}: ${result.target} changed and ${result.caseFile} added. Nothing was committed or pushed.\n`);
      return EXIT_OK;
    }
    if (subcommand === "rollback") {
      const result = await rollbackImprovement({ improvement, storageRoot, reviewer: reviewer! });
      ctx.stdout.write(`Rolled back ${improvement.id}: ${result.target} restored${result.caseFileRemoved ? " and the regression case removed" : ""}.\n`);
      return EXIT_OK;
    }
    return await runEvaluate({ ctx, values, env, bootstrap, improvement, storageRoot, projectDeps, deps });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function runEvaluate(input: {
  ctx: RunContext; values: Values; env: NodeJS.ProcessEnv; bootstrap: BootstrapModule; improvement: LoadedImprovement;
  storageRoot: string; projectDeps: ImprovementProjectDeps; deps: RunDependencies;
}): Promise<number> {
  const { ctx, values, env, bootstrap, improvement } = input;
  const restricted = values.restricted === true;
  const registryRuntime = await bootstrap.startProcessProviderRegistryRuntime(env);
  let models;
  try {
    models = bootstrap.resolveEvaluationModels({
      requested: values.model ?? [],
      configuredDefault: registryRuntime.configuredDefaultModelSelection ?? null,
      registry: registryRuntime.runtime.registryService,
    });
  } finally {
    registryRuntime.dispose();
  }
  const self = resolveSelfInvocation();
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const runCondition: RunImprovementCondition = async ({ condition, cases, prepare }) => {
    const runStorage = bootstrap.resolveCliStorageRoot(env, { skipUserConfig: restricted || input.deps.skipUserConfig === true, skipProjectConfig: restricted });
    const worktreeRoot = await createEvaluationWorktreeRoot(runStorage);
    try {
      const outcome = await bootstrap.runEvaluation({
        projectRoot: improvement.projectRoot, cases, models, parallel: false, storageRoot: runStorage, worktreeRoot, env, signal: abort.signal,
        runId: `${improvement.id.replaceAll("-", "_")}_e${improvement.evaluations.length + 1}_${condition}`,
        buildAgentCommand: ({ evaluationCase, model, cwd }) => ({
          file: self.file,
          args: [...self.prefixArgs, ...evaluationAgentArgs({ evaluationCase, model, cwd, restricted })],
          env: { ...env, ...self.env },
        }),
        prepareWorktree: ({ cwd }) => prepare(cwd),
        onLine: (line) => {
          if (line.type === "case-started") ctx.stderr.write(`${condition}: running ${line.caseName} with ${line.model}…\n`);
        },
      });
      return outcome.results;
    } finally {
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  try {
    const evaluation = await evaluateImprovement({
      improvement, storageRoot: input.storageRoot, models: models.map((model) => model.id), restricted, deps: input.projectDeps, runCondition,
    });
    ctx.stdout.write(formatImprovementEvaluation(evaluation, improvement.proposal.regressionCaseName));
    return evaluation.gate.passed ? EXIT_OK : EXIT_GATE_FAILED;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
