// `orvlet eval --experiment` entry from the eval command (specs/trace-evaluation-experiments.md).
import type { RunContext } from "@orvlet/shared-types";
import type { EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import type { BootstrapModule, RunDependencies } from "./cli-types.js";
import { runEvaluationExperimentCommand } from "./eval-experiment.js";
import { resolveSelfInvocation } from "./self-invocation.js";

/** `--experiment` and its options are their own mode (specs/trace-evaluation-experiments.md). */
export function evaluationExperimentUsageError(values: {
  experiment?: string; review?: string; out?: string; rerun?: string; grade?: string; labels?: string;
  case?: string[]; model?: string[]; parallel?: boolean; json?: boolean; list?: boolean; restricted?: boolean;
  "compare-skill"?: string; "compare-plugin"?: string; "add-suite"?: string; "list-suites"?: boolean; "run-id"?: string;
}): string | null {
  const others = ["case", "model", "parallel", "list", "compare-skill", "compare-plugin", "add-suite", "list-suites", "run-id"] as const;
  if (values.review !== undefined) {
    const conflicting = ([...others, "experiment", "rerun", "grade", "restricted"] as const).filter((key) => values[key] !== undefined && values[key] !== false);
    return conflicting.length > 0 ? `--review cannot be combined with --${conflicting.join(", --")}.` : null;
  }
  if (values.experiment === undefined) {
    const stray = (["out", "rerun", "grade", "labels"] as const).filter((key) => values[key] !== undefined);
    return stray.length > 0 ? `--${stray.join(", --")} needs --experiment or --review.` : null;
  }
  const conflicting = others.filter((key) => values[key] !== undefined && values[key] !== false);
  if (conflicting.length > 0) return `--experiment cannot be combined with --${conflicting.join(", --")}; the experiment file names the cases and models.`;
  if (values.grade !== undefined && values.rerun !== undefined) return "--grade and --rerun are mutually exclusive.";
  if (values.labels !== undefined && values.grade === undefined) return "--labels is used with --grade.";
  return null;
}

export function startEvaluationExperiment(input: {
  ctx: RunContext;
  bootstrap: BootstrapModule;
  env: NodeJS.ProcessEnv;
  projectRoot: string;
  cwd: string;
  cases: readonly EvaluationCaseEntry[];
  values: { experiment?: string; out?: string; rerun?: string; grade?: string; labels?: string; restricted?: boolean; json?: boolean };
  deps: Pick<RunDependencies, "skipUserConfig">;
  agentArgs: (input: { evaluationCase: EvaluationCaseEntry; model: { id: string }; cwd: string; restricted?: boolean }) => string[];
}): Promise<number> {
  const { values } = input;
  const restricted = values.restricted === true;
  const self = resolveSelfInvocation();
  return runEvaluationExperimentCommand({
    ctx: input.ctx,
    bootstrap: input.bootstrap,
    env: input.env,
    projectRoot: input.projectRoot,
    cwd: input.cwd,
    cases: input.cases,
    experimentPath: values.experiment!,
    restricted,
    json: values.json === true,
    storageOptions: { skipUserConfig: restricted || input.deps.skipUserConfig === true, skipProjectConfig: restricted },
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.rerun !== undefined ? { rerun: values.rerun } : {}),
    ...(values.grade !== undefined ? { grade: values.grade } : {}),
    ...(values.labels !== undefined ? { labels: values.labels } : {}),
    buildAgentCommand: ({ evaluationCase, model, cwd, extraArgs }) => ({
      file: self.file,
      args: [...self.prefixArgs, ...input.agentArgs({ evaluationCase, model, cwd, restricted }), ...extraArgs],
      env: { ...input.env, ...self.env },
    }),
  });
}
