/**
 * Evaluations (specs/evaluations.md): the case file format, results, and the `orvlet eval --json`
 * line protocol the Local Host reads. Runtime-validated on both sides.
 */
import { z } from "zod";
import { mainAgentProfileIdSchema } from "./agent-profiles.js";

export const EVALUATION_DEFAULT_TIMEOUT_SECONDS = 600;
export const EVALUATION_DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;

const relativePathSchema = z.string().trim().min(1).max(1024);

export const evaluationAssertionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("command"),
      run: z.string().trim().min(1).max(8000),
      timeout: z.number().int().min(1).max(1800).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("fileContains"),
      path: relativePathSchema,
      text: z.string().min(1).max(8000).optional(),
      pattern: z.string().min(1).max(2000).optional(),
    })
    .strict()
    .refine((value) => (value.text === undefined) !== (value.pattern === undefined), {
      message: "fileContains needs exactly one of text or pattern.",
    }),
  z.object({ type: z.literal("fileUnchanged"), path: relativePathSchema }).strict(),
]);
export type EvaluationAssertion = z.infer<typeof evaluationAssertionSchema>;

export const EVALUATION_CASE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/u;

export const evaluationCaseSchema = z
  .object({
    name: z.string().regex(EVALUATION_CASE_NAME_PATTERN, "Use letters, digits, space, '.', '_' or '-'."),
    prompt: z.string().trim().min(1).max(100_000),
    fixture: z.string().trim().min(1).max(256).optional(),
    timeout: z.number().int().min(10).max(3600).optional(),
    mode: z.enum(["build", "edit", "plan"]).optional(),
    agentProfile: mainAgentProfileIdSchema.optional(),
    assertions: z.array(evaluationAssertionSchema).min(1).max(20),
  })
  .strict();
export type EvaluationCase = z.infer<typeof evaluationCaseSchema>;

export const evaluationCaseListFileSchema = z
  .object({ cases: z.array(evaluationCaseSchema).min(1).max(200) })
  .strict();

export const evaluationCaseFileSchema = z.union([evaluationCaseSchema, evaluationCaseListFileSchema]);

/** A discovered case with the file it came from (relative to the project). */
export const evaluationCaseEntrySchema = evaluationCaseSchema.extend({ file: z.string().min(1) });
export type EvaluationCaseEntry = z.infer<typeof evaluationCaseEntrySchema>;

export const evaluationFileProblemSchema = z
  .object({ file: z.string().min(1), message: z.string() })
  .strict();
export type EvaluationFileProblem = z.infer<typeof evaluationFileProblemSchema>;

export const evaluationResultStatusSchema = z.enum([
  "passed",
  "failed",
  "error",
  "timeout",
  "cancelled",
]);
export type EvaluationResultStatus = z.infer<typeof evaluationResultStatusSchema>;

export const evaluationAssertionOutcomeSchema = z
  .object({ description: z.string(), passed: z.boolean(), detail: z.string().optional() })
  .strict();
export type EvaluationAssertionOutcome = z.infer<typeof evaluationAssertionOutcomeSchema>;

export const evaluationResultSchema = z
  .object({
    caseName: z.string(),
    caseFile: z.string(),
    /** `<provider>/<model>`. */
    model: z.string(),
    status: evaluationResultStatusSchema,
    durationMs: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    totalTokens: z.number().int().nonnegative().nullable(),
    costUsd: z.number().nonnegative().nullable(),
    sessionId: z.string().nullable(),
    transcriptPath: z.string().nullable(),
    assertions: z.array(evaluationAssertionOutcomeSchema),
    error: z.string().optional(),
  })
  .strict();
export type EvaluationResult = z.infer<typeof evaluationResultSchema>;

/** One line of `orvlet eval --json`. */
export const evaluationJsonLineSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("cases"),
      cases: z.array(evaluationCaseEntrySchema),
      problems: z.array(evaluationFileProblemSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("run-started"),
      runId: z.string().min(1),
      startedAt: z.number().int().nonnegative(),
      cases: z.array(z.string()),
      models: z.array(z.string()),
      parallel: z.boolean(),
    })
    .strict(),
  z
    .object({ type: z.literal("case-started"), caseName: z.string(), model: z.string() })
    .strict(),
  z.object({ type: z.literal("result"), result: evaluationResultSchema }).strict(),
  z
    .object({
      type: z.literal("run-finished"),
      runId: z.string().min(1),
      finishedAt: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      cancelled: z.boolean(),
    })
    .strict(),
]);
export type EvaluationJsonLine = z.infer<typeof evaluationJsonLineSchema>;

export type EvaluationRunStatus = "running" | "finished" | "cancelled" | "error";

/** A run as the Host records and the UI shows it. */
export interface EvaluationRunSummary {
  runId: string;
  workspaceKey: string;
  status: EvaluationRunStatus;
  startedAt: number;
  finishedAt: number | null;
  cases: string[];
  models: string[];
  parallel: boolean;
  passed: number;
  total: number;
  error: string | null;
}

export interface EvaluationRunDetail extends EvaluationRunSummary {
  results: EvaluationResult[];
}

export interface EvaluationCasesResult {
  cases: EvaluationCaseEntry[];
  problems: EvaluationFileProblem[];
}

/** Local Host workspace reference for evaluation calls. */
export interface EvaluationWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** Change notification of the evaluation service. */
export interface EvaluationRunChange {
  workspaceKey: string;
  runId: string;
}
