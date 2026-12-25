// `orvlet eval --skill-scenario` (specs/skill-scenario-eval.md): run one scenario file or the
// shipped scenarios through the real headless runtime with a persona answering questions, then
// write the report. Exit 0 when every scenario passed, 1 otherwise, 2 for usage or configuration.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";
import { prepareCliRuntimeEnv } from "./env.js";
import {
  BUNDLED_SKILL_SCENARIOS,
  createHeadlessDriver,
  findBundledSkillScenario,
  loadSkillScenarioFile,
  runSkillScenarios,
  type SkillScenario,
} from "./eval-skill-scenario/index.js";

/** The options of this command; `runBenchCommandIfRequested` intersects them with the other benches. */
export interface SkillScenarioValues {
  "skill-scenario"?: string;
  case?: string[];
  model?: string[];
  json?: boolean;
  out?: string;
  cwd?: string;
  restricted?: boolean;
}

const REPORT_FILE = "skill-scenario-report.json";
const SCENARIO_IDS = (): string => BUNDLED_SKILL_SCENARIOS.map((scenario) => scenario.id).join(", ");

async function resolveScenarios(
  values: SkillScenarioValues,
  fail: (message: string) => number,
): Promise<SkillScenario[] | number> {
  const target = values["skill-scenario"];
  if (target === undefined) return [];
  const cases = values.case ?? [];
  if (target === "bundled") {
    const unknown = cases.filter((id) => findBundledSkillScenario(id) === undefined);
    if (unknown.length > 0) {
      return fail(`Unknown bundled scenario: ${unknown.join(", ")}. Scenarios: ${SCENARIO_IDS()}.`);
    }
    return cases.length === 0
      ? [...BUNDLED_SKILL_SCENARIOS]
      : BUNDLED_SKILL_SCENARIOS.filter((scenario) => cases.includes(scenario.id));
  }
  const bundled = findBundledSkillScenario(target);
  if (bundled !== undefined) {
    if (cases.length > 0) return fail("--case selects bundled scenarios and cannot be combined with one bundled scenario.");
    return [bundled];
  }
  if (cases.length > 0) return fail("--case selects bundled scenarios; a scenario file holds one scenario.");
  try {
    return [await loadSkillScenarioFile(target)];
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export async function runSkillScenarioIfRequested(
  ctx: RunContext,
  values: SkillScenarioValues,
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  if (values["skill-scenario"] === undefined) return undefined;
  // The persona answers questions in a normal `edit` run; restricted mode denies everything that
  // asks, so combining them would silently weaken one of them instead of refusing (spec §CLI).
  if (values.restricted === true) {
    return fail(
      "--restricted cannot be combined with --skill-scenario: the persona answers questions, and restricted mode denies everything that asks.",
    );
  }
  const requestedModels = values.model ?? [];
  if (requestedModels.length > 1) return fail("--skill-scenario runs one model per invocation.");

  const resolved = await resolveScenarios(values, fail);
  if (typeof resolved === "number") return resolved;
  if (resolved.length === 0) return fail("No scenario selected.");

  const env = prepareCliRuntimeEnv(deps.env ?? process.env);
  const bootstrap = await loadBootstrapModule();
  const registryRuntime = await bootstrap.startProcessProviderRegistryRuntime(env);
  let modelId: string;
  try {
    // An unconfigured model fails here, before any repository is created (spec §CLI).
    const models = bootstrap.resolveEvaluationModels({
      requested: requestedModels,
      configuredDefault: registryRuntime.configuredDefaultModelSelection ?? null,
      registry: registryRuntime.runtime.registryService,
    });
    if (models.length === 0) return fail("No model is configured for this run.");
    modelId = models[0]!.id;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    registryRuntime.dispose();
  }

  let cwd: string;
  try {
    cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const out = resolve(cwd, values.out ?? REPORT_FILE);
  const createDriver = createHeadlessDriver({
    deps: { ...deps, env },
    options: { force: false, json: false, noColor: true, verbose: false },
  });

  try {
    const { report } = await runSkillScenarios(resolved, { createDriver, model: modelId });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (values.json) {
      ctx.stdout.write(
        `${JSON.stringify({ type: "skill-scenario-finished", report: out, summary: report.summary })}\n`,
      );
    } else {
      ctx.stdout.write(`Skill scenarios: ${JSON.stringify(report.summary)}\nReport: ${out}\n`);
    }
    return report.summary.passed === report.summary.scenarios ? 0 : 1;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
