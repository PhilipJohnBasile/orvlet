import { z } from "zod";

/**
 * Verifier-gated admission for synthetic training samples (row 1548, see
 * specs/synthetic-training-recipes-v153-row-1421.md "Verified admission").
 *
 * A recipe may declare one built-in verifier. Main runs that verifier's fixed harness through a
 * bounded local toolchain process; the generated text is compiled, never executed. Only an
 * accepted sample whose latest verification passed for its exact response digest is admitted to
 * exported training data. Failed and unjudged records stay with the run.
 */
export const SYNTHETIC_VERIFIER_IDS = ["python-syntax", "javascript-syntax", "python-execute", "javascript-execute"] as const;
export const syntheticTrainingVerifierIdSchema = z.enum(SYNTHETIC_VERIFIER_IDS);
export type SyntheticTrainingVerifierId = z.infer<typeof syntheticTrainingVerifierIdSchema>;

export const SYNTHETIC_VERIFIER_LABELS: Record<SyntheticTrainingVerifierId, string> = {
  "python-syntax": "Python syntax (python3 compile, no execution)",
  "javascript-syntax": "JavaScript syntax (node compile, no execution)",
  "python-execute": "Python execution (runs the sample in a read-only, network-off sandbox)",
  "javascript-execute": "JavaScript execution (runs the sample in a read-only, network-off sandbox)",
};

/** Verifiers that execute the sample; they carry sandbox `execution` provenance and a different scope. */
export const SYNTHETIC_EXECUTING_VERIFIER_IDS: readonly SyntheticTrainingVerifierId[] = ["python-execute", "javascript-execute"];
export const syntheticVerifierExecutes = (id: SyntheticTrainingVerifierId) => SYNTHETIC_EXECUTING_VERIFIER_IDS.includes(id);
/** What a passing record of this verifier establishes (it never establishes correctness or a repair). */
export const syntheticVerifierEstablishes = (id: SyntheticTrainingVerifierId) =>
  syntheticVerifierExecutes(id) ? ("runs-to-completion-in-sandbox" as const) : ("parses-in-declared-toolchain" as const);

export const syntheticTrainingVerifierSpecSchema = z
  .object({
    id: syntheticTrainingVerifierIdSchema,
    /** When true, a sample generated without constrained decoding stays unjudged. */
    requireConstrainedDecode: z.boolean(),
  })
  .strict();
export type SyntheticTrainingVerifierSpec = z.infer<typeof syntheticTrainingVerifierSpecSchema>;

export const SYNTHETIC_VERIFICATION_MAX_ATTEMPTS = 8;
export const SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS = 2_000;

export const syntheticVerificationUnjudgedReasonSchema = z.enum([
  /** The declared toolchain is not installed or cannot be used without an install prompt. */
  "toolchain-missing",
  /** The harness process exceeded its time bound and was killed. */
  "timeout",
  /** The harness exited abnormally or its output did not match the harness protocol. */
  "malformed-output",
  /** The known-good control did not pass or the known-bad control did not fail (no-op audit). */
  "controls-failed",
  /** The recipe requires constrained decoding and this sample was generated without it. */
  "constrained-decode-absent",
  /** The response holds several fenced code blocks, so the verified text would be ambiguous. */
  "ambiguous-sample",
  /** The user cancelled while this sample was being judged; the sample has no verdict. */
  "cancelled",
  /** No OS sandbox could confine the execution, or the confinement probe was not denied. */
  "sandbox-unavailable",
]);
export type SyntheticVerificationUnjudgedReason = z.infer<typeof syntheticVerificationUnjudgedReasonSchema>;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const timestamp = z.number().int().nonnegative();
const boundedText = (maximum: number) =>
  z
    .string()
    .max(maximum)
    .refine((value) => !Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) || codePoint === 0x7f;
    }), "Control characters are not allowed.");

export const syntheticVerificationControlSchema = z.enum(["passed", "failed", "unjudged"]);

export const syntheticVerificationToolchainSchema = z
  .object({
    command: z.enum(["python3", "node"]),
    path: boundedText(4_096),
    realPath: boundedText(4_096),
    sha256: digest,
    /** The version the harness process itself reported in this invocation. */
    version: boundedText(200).optional(),
  })
  .strict();
export const syntheticVerificationExecutionSchema = z
  .object({
    enforcement: z.enum(["seatbelt", "bubblewrap"]),
    mode: z.literal("read-only"),
    network: z.literal("off"),
    /** A write outside the private scratch folder was attempted before judging and was denied. */
    confinementProbe: z.literal("write-denied"),
    /** The sample's own exit status; absent when it was ended by a signal. */
    exitCode: z.number().int().nullable(),
    signal: boundedText(32).nullable(),
  })
  .strict();
export type SyntheticVerificationExecution = z.infer<typeof syntheticVerificationExecutionSchema>;

/**
 * Repair proof (row 1548): the recipe's broken input was run through the same execute verifier,
 * toolchain and sandbox as the repaired sample. A repair is verified only when `broken.outcome` is
 * `failed` here and the record itself is `passed`. `syntaxComparison` records what the sibling
 * syntax verifier said about the same broken input, so a validator that accepts code that really
 * fails is visible rather than asserted.
 */
export const syntheticVerificationRepairSchema = z
  .object({
    brokenSHA256: digest,
    broken: z
      .object({
        outcome: z.enum(["passed", "failed", "unjudged"]),
        reason: syntheticVerificationUnjudgedReasonSchema.optional(),
        exitCode: z.number().int().nullable().optional(),
        signal: boundedText(32).nullable().optional(),
        diagnostic: boundedText(SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS).optional(),
      })
      .strict(),
    syntaxComparison: z
      .object({
        verifierId: z.enum(["python-syntax", "javascript-syntax"]),
        outcome: z.enum(["passed", "failed", "unjudged"]),
        diagnostic: boundedText(SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS).optional(),
      })
      .strict(),
  })
  .strict();
export type SyntheticVerificationRepair = z.infer<typeof syntheticVerificationRepairSchema>;

export type SyntheticVerificationToolchain = z.infer<typeof syntheticVerificationToolchainSchema>;

export const syntheticSampleVerificationSchema = z
  .object({
    verifierId: syntheticTrainingVerifierIdSchema,
    harnessVersion: z.number().int().positive(),
    harnessSHA256: digest,
    responseSHA256: digest,
    outcome: z.enum(["passed", "failed", "unjudged"]),
    reason: syntheticVerificationUnjudgedReasonSchema.optional(),
    toolchain: syntheticVerificationToolchainSchema.optional(),
    /** Present for executing verifiers once the sample itself ran (passed or failed). */
    execution: syntheticVerificationExecutionSchema.optional(),
    /** Present on executing verifications of a repair recipe once the broken input was judged. */
    repair: syntheticVerificationRepairSchema.optional(),
    controls: z.object({ positive: syntheticVerificationControlSchema, negative: syntheticVerificationControlSchema }).strict().optional(),
    diagnostic: boundedText(SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    verifiedAt: timestamp,
  })
  .strict()
  .superRefine((record, context) => {
    if ((record.outcome === "unjudged") !== (record.reason !== undefined)) {
      context.addIssue({ code: "custom", path: ["reason"], message: "Only an unjudged verification carries an unjudged reason." });
    }
    if (record.outcome !== "unjudged" && (!record.toolchain || record.controls?.positive !== "passed" || record.controls.negative !== "failed")) {
      context.addIssue({ code: "custom", path: ["outcome"], message: "A judged verification needs its toolchain and valid positive/negative controls." });
    }
    const executes = syntheticVerifierExecutes(record.verifierId);
    if (record.repair && !executes) {
      context.addIssue({ code: "custom", path: ["repair"], message: "Only an executing verification carries a repair proof." });
    }
    if (record.outcome !== "unjudged" && executes !== (record.execution !== undefined)) {
      context.addIssue({ code: "custom", path: ["execution"], message: "A judged executing verification carries its sandbox execution record; a syntax verification never does." });
    }
  });
export type SyntheticSampleVerification = z.infer<typeof syntheticSampleVerificationSchema>;

/**
 * The latest verification decides admission; it must be bound to the sample's current response.
 * For a repair recipe (`repairBrokenSHA256` is the digest of the recipe's broken input) the record
 * must also carry a repair proof for that exact input in which the broken input failed.
 */
export function syntheticSampleAdmitted(sample: {
  readonly review: string;
  readonly responseSHA256: string;
  readonly verifications?: readonly SyntheticSampleVerification[];
}, repairBrokenSHA256?: string): boolean {
  const latest = sample.verifications?.at(-1);
  if (!(sample.review === "accepted" && latest?.outcome === "passed" && latest.responseSHA256 === sample.responseSHA256)) return false;
  if (repairBrokenSHA256 === undefined) return true;
  return latest.repair?.brokenSHA256 === repairBrokenSHA256 && latest.repair.broken.outcome === "failed";
}
