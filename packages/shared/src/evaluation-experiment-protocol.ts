/**
 * `orvlet eval --experiment … --json` and `orvlet eval --review … --json` line protocol
 * (specs/trace-evaluation-experiments.md, "JSON lines"). One JSON object per stdout line; a reader
 * validates every line with `parseExperimentJsonLine` and treats anything else as an error.
 */
import { z } from "zod";

export const EXPERIMENT_JSON_PROTOCOL = 1;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const base = { protocol: z.literal(EXPERIMENT_JSON_PROTOCOL) };
const role = z.enum(["baseline", "candidate"]);
const counts = z.record(z.string(), z.number().nullable());

export const experimentJsonLineSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...base,
      type: z.literal("experiment-started"),
      name: z.string(),
      experimentSha256: sha256,
      corpusSha256: sha256,
      models: z.array(z.string()),
      heldOut: z.number().int(),
      excluded: z.array(z.object({ case: z.string(), reason: z.string() }).strict()),
      plannedTrajectories: z.number().int(),
      leakageWarnings: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("trajectory-started"),
      caseName: z.string(),
      model: z.string(),
      condition: role,
      conditionId: z.string(),
      repetition: z.number().int(),
      attempt: z.number().int().nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("trajectory"),
      caseName: z.string(),
      model: z.string(),
      condition: role,
      repetition: z.number().int(),
      attempt: z.number().int().nullable(),
      status: z.enum(["passed", "failed", "error", "timeout", "cancelled"]),
      verifiedSuccess: z.boolean(),
      invalid: z.boolean(),
      rubricPassed: z.boolean(),
      withinBudget: z.boolean(),
      falseCompletionClaim: z.boolean(),
      compactions: z.number().int(),
      totalTokens: z.number().nullable(),
      costUsd: z.number().nullable(),
      durationMs: z.number(),
      transcriptSha256: sha256.nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("experiment-finished"),
      report: z.string(),
      reportSha256: sha256,
      cancelled: z.boolean(),
      exitCode: z.union([z.literal(0), z.literal(1)]),
      summary: z.record(z.string(), z.object({ baseline: counts, candidate: counts }).strict()),
      paired: z.object({ candidateWins: z.number().int(), baselineWins: z.number().int(), ties: z.number().int() }).strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("graded"),
      report: z.string(),
      reportSha256: sha256,
      labelled: z.number().int().nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review-finished"),
      report: z.string(),
      reportSha256: sha256,
      summary: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("lara-finished"),
      report: z.string(),
      reportSha256: sha256,
      gate: z
        .object({
          tauAboveRandomAtEveryBudget: z.boolean(),
          tauAboveNaiveAtEveryBudget: z.boolean(),
          pairedPositiveAtLeast15Of20: z.boolean(),
          eceImprovesAtLeast10PercentAtEveryBudget: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...base, type: z.literal("error"), message: z.string(), exitCode: z.literal(2) }).strict(),
]);
export type ExperimentJsonLine = z.infer<typeof experimentJsonLineSchema>;

/** Distributive omit so each union member keeps its own fields. */
type WithoutProtocol<T> = T extends unknown ? Omit<T, "protocol"> : never;
export type ExperimentJsonLineInput = WithoutProtocol<ExperimentJsonLine>;

/** Serializes one line after validating it, so the CLI can never emit an off-protocol line. */
export function formatExperimentJsonLine(line: ExperimentJsonLineInput): string {
  return `${JSON.stringify(experimentJsonLineSchema.parse({ protocol: EXPERIMENT_JSON_PROTOCOL, ...line }))}\n`;
}

export function parseExperimentJsonLine(text: string): { line: ExperimentJsonLine } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: "The line is not JSON." };
  }
  const parsed = experimentJsonLineSchema.safeParse(value);
  return parsed.success ? { line: parsed.data } : { error: parsed.error.issues[0]?.message ?? "Invalid line." };
}

/** Folders (relative to the project) where Settings → Evaluations looks for experiment files. */
export const EXPERIMENT_FILE_FOLDERS = ["evals/experiments", ".orvlet/evals/experiments"] as const;
/** Folder (relative to the project) where runs started from Settings write their reports. */
export const EXPERIMENT_REPORT_FOLDER = ".orvlet/evals/experiment-reports";
const EXPERIMENT_FILE_PATTERN = /^(?:evals|\.orvlet\/evals)\/experiments\/[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}\.json$/u;

/** True for a project-relative experiment file path Settings may run. */
export function isExperimentFilePath(path: string): boolean {
  return EXPERIMENT_FILE_PATTERN.test(path) && !path.includes("..");
}

export interface EvaluationExperimentFile {
  /** Relative to the project. */
  file: string;
  name: string | null;
  heldOut: number;
  models: string[];
  conditions: { baseline: string; candidate: string } | null;
  /** Why the file cannot run (invalid JSON or schema); null when it is valid. */
  problem: string | null;
}

export interface EvaluationExperimentConditionCounts {
  trajectories: number;
  successesWithinBudget: number;
  falseCompletionClaims: number;
  invalid: number;
  pricedCostUsd: number | null;
}

export interface EvaluationExperimentReportSummary {
  /** Absolute path of the report file. */
  file: string;
  name: string;
  createdAt: string;
  cancelled: boolean;
  reportSha256: string;
  excluded: number;
  models: { model: string; baseline: EvaluationExperimentConditionCounts; candidate: EvaluationExperimentConditionCounts }[];
  paired: { candidateWins: number; baselineWins: number; ties: number };
  /** Keep-or-revert verdict per model from repeated paired draws (row 2744). */
  verdicts: Array<{ model: string; text: string }>;
}

export interface EvaluationExperimentRunState {
  runId: string;
  workspacePath: string;
  file: string;
  status: "running" | "finished" | "cancelled" | "error";
  startedAt: number;
  finishedAt: number | null;
  plannedTrajectories: number | null;
  finishedTrajectories: number;
  verifiedTrajectories: number;
  /** Absolute report path once written. */
  report: string | null;
  error: string | null;
}

export interface EvaluationExperimentListing {
  files: EvaluationExperimentFile[];
  reports: EvaluationExperimentReportSummary[];
  running: EvaluationExperimentRunState | null;
}
