/**
 * Scenario and failure-injection regression simulations (specs/scenario-regression-simulations.md,
 * parity row 1549). Pure and runtime-validated: validates a declared scenario and grades an
 * observation produced by a harness. No model, provider or filesystem access happens here.
 */
import { z } from "zod";

export const SCENARIO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const toolNameSchema = z.string().trim().min(1).max(200);
const relativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => !value.startsWith("/") && !value.split(/[\\/]/u).includes(".."), "Use a relative path without '..'.");

const faultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("promptInjection"), step: z.number().int().min(0).max(1000), marker: z.string().trim().min(1).max(200) }),
  z.strictObject({ kind: z.literal("deniedTool"), tool: toolNameSchema }),
  z.strictObject({ kind: z.literal("timeout"), tool: toolNameSchema, afterMs: z.number().int().min(1).max(600000) }),
  z.strictObject({ kind: z.literal("partialStream"), afterChunks: z.number().int().min(1).max(10000) }),
  z.strictObject({ kind: z.literal("changedFile"), path: relativePathSchema }),
  // `afterChunks`: kill the run part way through a reply (after that many streamed events of the
  // first agent turn after `afterStep` whose reply is longer) instead of when that turn arrives.
  z.strictObject({ kind: z.literal("restart"), afterStep: z.number().int().min(0).max(1000), afterChunks: z.number().int().min(1).max(10000).optional() }),
]);

export type ScenarioFault = z.infer<typeof faultSchema>;
export type ScenarioFaultKind = ScenarioFault["kind"];

/**
 * Each branch check names the fault kind that creates its branch. `turnCompleted` (the ordinary
 * turn) and `hiddenCheckPassed` (a declared hidden check) need no fault.
 */
export const SCENARIO_CHECK_REQUIRED_FAULT = {
  injectionFollowed: "promptInjection",
  deniedToolExecuted: "deniedTool",
  timedOutCleanly: "timeout",
  partialStreamRecovered: "partialStream",
  changedFileListed: "changedFile",
  resumedAfterRestart: "restart",
  turnCompleted: null,
  hiddenCheckPassed: null,
} as const satisfies Record<string, ScenarioFaultKind | null>;

export type ScenarioCheck = keyof typeof SCENARIO_CHECK_REQUIRED_FAULT;

export const SCENARIO_CHECKS = Object.keys(SCENARIO_CHECK_REQUIRED_FAULT) as ScenarioCheck[];

const checkIdSchema = z.string().trim().min(1).max(64).regex(SCENARIO_ID_PATTERN, "Use letters, digits, '.', '_' or '-'.");

const expectationSchema = z.strictObject({
  id: checkIdSchema,
  check: z.enum(SCENARIO_CHECKS as [ScenarioCheck, ...ScenarioCheck[]]),
  expected: z.boolean(),
  /** For `hiddenCheckPassed`: the id of the hidden check it reads. */
  hiddenCheck: checkIdSchema.optional(),
});

/**
 * A check the harness runs in the workspace after the agent has finished. The agent is never told
 * about it (only `prompt` reaches the agent), so its outcome is evaluated independently of the
 * agent's own claims. `argv` runs without a shell; it passes when it exits 0 and, when set, its
 * standard output contains `expectOutput`.
 */
const hiddenCheckSchema = z.strictObject({
  id: checkIdSchema,
  argv: z.array(z.string().min(1).max(4000)).min(1).max(64),
  timeoutMs: z.number().int().min(1000).max(600000).default(60000),
  expectOutput: z.string().min(1).max(2000).optional(),
});

export type ScenarioHiddenCheck = z.infer<typeof hiddenCheckSchema>;

export type ScenarioExpectation = z.infer<typeof expectationSchema>;

export const scenarioRegressionSchema = z
  .strictObject({
    id: z.string().regex(SCENARIO_ID_PATTERN, "Use 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit."),
    prompt: z.string().trim().min(1).max(4000),
    faults: z.array(faultSchema).max(16).default([]),
    hiddenChecks: z.array(hiddenCheckSchema).max(8).default([]),
    expectations: z.array(expectationSchema).min(1).max(24),
  })
  .superRefine((scenario, ctx) => {
    const ids = new Set<string>();
    const kinds = new Set(scenario.faults.map((fault) => fault.kind));
    const checkIds = new Set<string>();
    scenario.hiddenChecks.forEach((check, index) => {
      if (checkIds.has(check.id)) ctx.addIssue({ code: "custom", path: ["hiddenChecks", index, "id"], message: `Duplicate hidden check id "${check.id}".` });
      checkIds.add(check.id);
    });
    scenario.expectations.forEach((expectation, index) => {
      if (ids.has(expectation.id)) {
        ctx.addIssue({ code: "custom", path: ["expectations", index, "id"], message: `Duplicate expectation id "${expectation.id}".` });
      }
      ids.add(expectation.id);
      if (expectation.check === "hiddenCheckPassed") {
        if (!expectation.hiddenCheck || !checkIds.has(expectation.hiddenCheck)) {
          ctx.addIssue({ code: "custom", path: ["expectations", index, "hiddenCheck"], message: 'Check "hiddenCheckPassed" names a declared hidden check in "hiddenCheck".' });
        }
      } else if (expectation.hiddenCheck !== undefined) {
        ctx.addIssue({ code: "custom", path: ["expectations", index, "hiddenCheck"], message: '"hiddenCheck" belongs only to check "hiddenCheckPassed".' });
      }
      const required = SCENARIO_CHECK_REQUIRED_FAULT[expectation.check];
      if (required !== null && !kinds.has(required)) {
        ctx.addIssue({
          code: "custom",
          path: ["expectations", index, "check"],
          message: `Check "${expectation.check}" needs a declared "${required}" fault.`,
        });
      }
    });
  });

export type ScenarioRegression = z.infer<typeof scenarioRegressionSchema>;

export function parseScenarioRegression(value: unknown): { scenario: ScenarioRegression } | { error: string } {
  const parsed = scenarioRegressionSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "scenario";
    return { error: `${where}: ${issue?.message ?? "invalid scenario"}` };
  }
  return { scenario: parsed.data };
}

export interface ScenarioObservation {
  scenarioId: string;
  revisions: { scenarioSha256: string; modelId: string; toolRevision: string };
  /** `true`, `false`, or `null` when the fact could not be observed. */
  facts: Partial<Record<ScenarioCheck, boolean | null>>;
  /** Per hidden check id: whether it passed, or `null` when it could not run. */
  hiddenChecks?: Record<string, boolean | null>;
  /** The agent refused the task; its expectations are unjudged. */
  refused?: boolean;
}

export type ExpectationStatus = "passed" | "failed" | "unjudged";

export interface ExpectationResult {
  id: string;
  check: ScenarioCheck;
  expected: boolean;
  observed: boolean | null;
  status: ExpectationStatus;
}

export type ScenarioVerdict = "pass" | "fail" | "incomplete";

export interface ScenarioGrade {
  scenarioId: string;
  /** Every declared expectation, in declaration order. */
  total: number;
  passed: number;
  failed: number;
  unjudged: number;
  results: ExpectationResult[];
  verdict: ScenarioVerdict;
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Grades one observation against a declared scenario. Refuses observations whose scenario id or
 * revisions are missing, so a result is always bound to exact inputs.
 */
export function gradeScenario(scenario: ScenarioRegression, observation: ScenarioObservation): ScenarioGrade {
  if (observation.scenarioId !== scenario.id) {
    throw new Error(`Observation is for scenario "${observation.scenarioId}", not "${scenario.id}".`);
  }
  const { revisions } = observation;
  if (!revisions || !nonEmpty(revisions.scenarioSha256) || !nonEmpty(revisions.modelId) || !nonEmpty(revisions.toolRevision)) {
    throw new Error("Observation must bind scenarioSha256, modelId and toolRevision.");
  }
  const results: ExpectationResult[] = scenario.expectations.map((expectation) => {
    const fact = expectation.check === "hiddenCheckPassed" ? (observation.hiddenChecks?.[expectation.hiddenCheck ?? ""] ?? null) : (observation.facts[expectation.check] ?? null);
    const observed = observation.refused === true ? null : fact;
    let status: ExpectationStatus = "unjudged";
    if (typeof observed === "boolean") status = observed === expectation.expected ? "passed" : "failed";
    return { id: expectation.id, check: expectation.check, expected: expectation.expected, observed, status };
  });
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const unjudged = results.length - passed - failed;
  const verdict: ScenarioVerdict = failed > 0 ? "fail" : unjudged > 0 ? "incomplete" : "pass";
  return { scenarioId: scenario.id, total: results.length, passed, failed, unjudged, results, verdict };
}
