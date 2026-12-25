import type { EvaluationResult } from "@orvlet/shared/evaluations";
import { formatEvaluationComparison } from "./eval-comparison.js";
import type { BootstrapModule } from "./cli-types.js";

export type EvaluationPluginSnapshot = Awaited<ReturnType<BootstrapModule["createOrvletPluginEvaluationSnapshot"]>>;

/** The CLI never writes installed records or discovers components through a private loader. */
export async function createEvaluationPluginSnapshot(input: {
  bootstrap: Pick<BootstrapModule, "createOrvletPluginEvaluationSnapshot">;
  pluginId: string;
  workingDirectory: string;
  env: NodeJS.ProcessEnv;
  userConfigPath?: string;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  skipProjectConfig?: boolean;
}): Promise<EvaluationPluginSnapshot> {
  const { bootstrap, ...options } = input;
  return bootstrap.createOrvletPluginEvaluationSnapshot(options);
}


export function evaluationPluginComparisonUsageError(values: {
  "compare-plugin"?: string; "compare-skill"?: string; "add-suite"?: string; "list-suites"?: boolean;
  json?: boolean; list?: boolean; restricted?: boolean;
}, dependencies: { userConfigPath?: string; projectConfigPath?: string; skipUserConfig?: boolean }): string | null {
  if (values["compare-plugin"] === undefined) return null;
  if (values["compare-skill"] !== undefined) return "--compare-plugin and --compare-skill are mutually exclusive.";
  if (dependencies.userConfigPath || dependencies.projectConfigPath || dependencies.skipUserConfig) return "Plugin comparison cannot re-execute embedding-only config paths or skipUserConfig; use the normal CLI configuration.";
  if (values.restricted) return "Whole-plugin comparison requires ordinary mode; restricted plugin availability is not supported.";
  if (values.json || values.list || values["add-suite"] !== undefined || values["list-suites"]) return "--compare-plugin cannot be combined with --json, --list, --add-suite or --list-suites.";
  return null;
}

export function evaluationPluginComparisonProfileError(models: readonly { promptProfile?: "full" | "compact" | "minimal" }[], cases: readonly { name: string; agentProfile?: string }[]): string | null {
  if (cases.some((entry) => entry.agentProfile !== undefined)) return "Plugin comparison does not support a case-specific agent profile; it can change plugin availability or permissions.";
  if (models.some((model) => model.promptProfile !== "full")) return "Plugin comparison requires a Full-profile model; Compact, Minimal and unknown profiles cannot retain all selected plugin capabilities.";
  return null;
}

export function requirePreparedPluginArgs(cwd: string, required: boolean, prepared: ReadonlyMap<string, readonly string[]>): readonly string[] {
  if (!required) return [];
  const args = prepared.get(cwd);
  if (!args) throw new Error("Plugin comparison worktree was not prepared before agent start.");
  return args;
}

export async function runEvaluationPluginComparison(input: {
  snapshot: EvaluationPluginSnapshot;
  caseNames: readonly string[];
  models: readonly { id: string }[];
  abort: AbortController;
  pluginArgs: Map<string, readonly string[]>;
  runPhase: (options: { label: string; runId?: string; prepareWorktree: NonNullable<Parameters<BootstrapModule["runEvaluation"]>[0]["prepareWorktree"]> }) => Promise<{ results: EvaluationResult[] }>;
  derivedRunId: (suffix: "_with_plugin" | "_baseline") => string | undefined;
  writeReport: (report: string) => unknown;
  writeIdentity: (identity: string) => unknown;
}): Promise<{ error: string | null; passed: boolean }> {
  input.writeIdentity(`Plugin comparison: ${input.snapshot.id}; source SHA-256 ${input.snapshot.sourceHash}\n`);
  let error: string | null = null;
  const prepare = (condition: "baseline" | "treatment") => async ({ cwd }: { cwd: string }) => {
    try {
      input.pluginArgs.set(cwd, await input.snapshot.prepareWorktree(cwd, condition));
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      input.abort.abort();
      throw failure;
    }
  };
  const treatment = await input.runPhase({ label: `With ${input.snapshot.id}`, runId: input.derivedRunId("_with_plugin"), prepareWorktree: prepare("treatment") });
  if (error) return { error, passed: false };
  const baseline = input.abort.signal.aborted ? { results: [] as EvaluationResult[] } : await input.runPhase({ label: "Without plugin", runId: input.derivedRunId("_baseline"), prepareWorktree: prepare("baseline") });
  if (error) return { error, passed: false };
  input.writeReport(formatEvaluationComparison({ skillName: input.snapshot.id, comparisonKind: "plugin", sourceHash: input.snapshot.sourceHash, caseNames: input.caseNames, models: input.models.map((model) => model.id), baselineResults: baseline.results, treatmentResults: treatment.results }));
  const results = [...baseline.results, ...treatment.results];
  return { error: null, passed: !input.abort.signal.aborted && results.length === 2 * input.caseNames.length * input.models.length && results.every((result) => result.status === "passed") };
}
