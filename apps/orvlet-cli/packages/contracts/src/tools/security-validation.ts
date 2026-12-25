// ============================================================
// Threat-model-driven security finding validation (specs/security-finding-validation.md):
// the threat model and findings ledger files, and the security_trace, security_history,
// security_finding, security_validate and security_review tools.
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { SECURITY_FINDING_FINGERPRINT_PATTERN, SECURITY_SCAN_SEVERITIES } from "./workspace-inspection.js";

export const SECURITY_TRACE_TOOL_NAME = "security_trace";
export const SECURITY_HISTORY_TOOL_NAME = "security_history";
export const SECURITY_FINDING_TOOL_NAME = "security_finding";
export const SECURITY_VALIDATE_TOOL_NAME = "security_validate";
export const SECURITY_REVIEW_TOOL_NAME = "security_review";

export const SECURITY_THREAT_MODEL_DEFAULT_PATH = ".orvlet/threat-model.json";
export const SECURITY_FINDINGS_DEFAULT_PATH = ".orvlet/security-findings.json";
export const SECURITY_THREAT_MODEL_MAX_BYTES = 256 * 1024;
export const SECURITY_LEDGER_MAX_BYTES = 8 * 1024 * 1024;
export const SECURITY_LEDGER_MAX_FINDINGS = 1_000;
export const SECURITY_PATCH_MAX_BYTES = 256 * 1024;
export const SECURITY_OUTPUT_TAIL_CHARS = 2_000;

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
export const SECURITY_FINDING_ID_PATTERN = /^F-[0-9a-f]{12}$/u;
export const GIT_COMMIT_ID_PATTERN = /^[0-9a-f]{40}$/u;

const idField = z.string().regex(ID_PATTERN, "Ids are 1-64 letters, digits, '.', '_' or '-'");
const textField = (max: number) => z.string().min(1).max(max);
const commandField = z.array(z.string().min(1).max(4096)).min(1).max(32);
const timeoutField = contractInteger().min(1).max(300);

// ---------------- Threat model file ----------------

export const SecurityThreatModelSchema = z
  .object({
    version: z.literal(1),
    system: textField(200),
    description: z.string().max(4000).optional(),
    assets: z.array(z.object({ id: idField, description: textField(1000) }).strict()).max(100),
    entryPoints: z
      .array(
        z
          .object({
            id: idField,
            file: textField(4096),
            symbol: textField(200),
            trust: z.enum(["untrusted", "authenticated", "internal"]).optional(),
            description: z.string().max(1000).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    trustBoundaries: z.array(z.object({ id: idField, description: textField(1000) }).strict()).max(100).optional(),
    threats: z
      .array(
        z
          .object({
            id: idField,
            title: textField(200),
            category: z.string().max(100).optional(),
            description: z.string().max(4000).optional(),
            entryPoint: idField,
            sink: z.object({ file: textField(4096), symbol: textField(200) }).strict().optional(),
            assets: z.array(idField).max(100).optional(),
            preconditions: z.array(textField(1000)).max(50).optional(),
            reproduction: z
              .object({
                command: commandField,
                reproducedWhen: z
                  .object({ exitCode: contractInteger().min(0).max(255).optional(), outputIncludes: textField(200) })
                  .strict(),
                timeoutSeconds: timeoutField.optional(),
              })
              .strict(),
            regression: z.object({ command: commandField, timeoutSeconds: timeoutField.optional() }).strict().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type SecurityThreatModel = z.infer<typeof SecurityThreatModelSchema>;
export type SecurityThreat = SecurityThreatModel["threats"][number];

// ---------------- Findings ledger file ----------------

export const SECURITY_FINDING_STATES = [
  "candidate",
  "reproduced",
  "not_reproduced",
  "dismissed",
  "patch_proposed",
  "patch_retested",
  "patch_reviewed",
  "repair_verified",
] as const;
export type SecurityFindingState = (typeof SECURITY_FINDING_STATES)[number];
export const SECURITY_FINDING_ORIGINS = ["model", "scanner", "history", "user", "import"] as const;
export type SecurityFindingOrigin = (typeof SECURITY_FINDING_ORIGINS)[number];
export const SECURITY_VALIDATION_KINDS = ["reproduce", "patch_retest", "repair_verify"] as const;
export const SECURITY_REVIEW_DECISIONS = ["confirm", "dismiss", "approve_patch", "reject_patch"] as const;
export type SecurityReviewDecision = (typeof SECURITY_REVIEW_DECISIONS)[number];

export const SecurityReachabilityStepSchema = z
  .object({ symbol: z.string(), file: z.string(), line: contractInteger().positive() })
  .strict();
export type SecurityReachabilityStep = z.infer<typeof SecurityReachabilityStepSchema>;

export const SecurityReachabilitySchema = z
  .object({
    status: z.enum(["reachable", "unreachable", "unknown"]),
    path: z.array(SecurityReachabilityStepSchema).max(200),
    reason: z.string().optional(),
  })
  .strict();
export type SecurityReachability = z.infer<typeof SecurityReachabilitySchema>;

export const SecurityValidationRecordSchema = z
  .object({
    kind: z.enum(SECURITY_VALIDATION_KINDS),
    revision: z.string().regex(GIT_COMMIT_ID_PATTERN),
    patchSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    patchApplied: z.boolean().optional(),
    reviewedPatchPresent: z.boolean().optional(),
    command: z.array(z.string()),
    exitCode: contractInteger().nullable(),
    timedOut: z.boolean(),
    reproduced: z.boolean(),
    regression: z
      .object({ command: z.array(z.string()), exitCode: contractInteger().nullable(), timedOut: z.boolean(), passed: z.boolean() })
      .strict()
      .optional(),
    error: z.string().optional(),
    outputSha256: z.string(),
    outputTail: z.string(),
    durationMs: contractInteger().nonnegative(),
    at: z.string(),
    sandbox: z.string(),
  })
  .strict();
export type SecurityValidationRecord = z.infer<typeof SecurityValidationRecordSchema>;

export const SecurityReviewRecordSchema = z
  .object({
    decision: z.enum(SECURITY_REVIEW_DECISIONS),
    note: z.string().max(1000).optional(),
    patchSha256: z.string().optional(),
    stateBefore: z.enum(SECURITY_FINDING_STATES),
    by: z.literal("user"),
    /** The tool call the user approved (the approval event in the session's history). */
    toolCallId: z.string().max(200).optional(),
    at: z.string(),
  })
  .strict();
export type SecurityReviewRecord = z.infer<typeof SecurityReviewRecordSchema>;

export const SecurityFindingRecordSchema = z
  .object({
    id: z.string().regex(SECURITY_FINDING_ID_PATTERN),
    threatId: idField,
    title: textField(200),
    message: textField(2000),
    file: textField(4096),
    line: contractInteger().positive(),
    revision: z.string().regex(GIT_COMMIT_ID_PATTERN),
    blob: z.string().regex(GIT_COMMIT_ID_PATTERN),
    introducedIn: z.string().regex(GIT_COMMIT_ID_PATTERN).optional(),
    origin: z.enum(SECURITY_FINDING_ORIGINS),
    importedOrigin: z.enum(SECURITY_FINDING_ORIGINS).optional(),
    rule: z.string().max(200).optional(),
    fingerprint: z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN).optional(),
    state: z.enum(SECURITY_FINDING_STATES),
    importedState: z.string().max(100).optional(),
    reachability: SecurityReachabilitySchema.optional(),
    patch: z.object({ sha256: z.string(), content: z.string(), proposedAt: z.string() }).strict().optional(),
    validations: z.array(SecurityValidationRecordSchema).max(200),
    reviews: z.array(SecurityReviewRecordSchema).max(200),
    /**
     * Records of an entry the security tools did not write or whose state they do not back
     * (specs/security-finding-validation.md, "Ledger integrity"). Kept for the user; never evidence.
     */
    unverified: z
      .object({
        reason: z.string().max(1000),
        patch: z.object({ sha256: z.string(), content: z.string(), proposedAt: z.string() }).strict().optional(),
        validations: z.array(SecurityValidationRecordSchema).max(200),
        reviews: z.array(SecurityReviewRecordSchema).max(200),
      })
      .strict()
      .optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** HMAC-SHA256 of the rest of the record with this user's seal key (written by the tools only). */
    seal: z.string().max(64).optional(),
  })
  .strict();
export type SecurityFindingRecord = z.infer<typeof SecurityFindingRecordSchema>;

export const SecurityFindingsLedgerSchema = z
  .object({
    version: z.literal(1),
    /**
     * How many times the security tools wrote this ledger; matches the head record Orvlet keeps in
     * its private state (specs/security-finding-validation.md, "Ledger integrity").
     */
    sequence: contractInteger().min(0).optional(),
    findings: z.array(SecurityFindingRecordSchema).max(SECURITY_LEDGER_MAX_FINDINGS),
  })
  .strict();
export type SecurityFindingsLedger = z.infer<typeof SecurityFindingsLedgerSchema>;

/**
 * The head record of one findings ledger, kept in Orvlet's private state next to the seal key
 * (never in the workspace): the last copy of every finding the security tools wrote, the write
 * counter and an HMAC over both (specs/security-finding-validation.md, "Ledger integrity").
 */
export const SecurityLedgerHeadSchema = z
  .object({
    version: z.literal(1),
    identity: z.string().min(1).max(4096),
    ledger: z.string().min(1).max(4096),
    sequence: contractInteger().min(1),
    findings: z.array(SecurityFindingRecordSchema).max(SECURITY_LEDGER_MAX_FINDINGS),
    updatedAt: z.string(),
    mac: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type SecurityLedgerHead = z.infer<typeof SecurityLedgerHeadSchema>;

/** A short view of a finding returned by the tools. */
export const SecurityFindingSummarySchema = z
  .object({
    id: z.string(),
    threatId: z.string(),
    file: z.string(),
    line: contractInteger(),
    revision: z.string(),
    origin: z.enum(SECURITY_FINDING_ORIGINS),
    state: z.enum(SECURITY_FINDING_STATES),
    title: z.string(),
  })
  .strict();
export type SecurityFindingSummary = z.infer<typeof SecurityFindingSummarySchema>;

const threatModelPathField = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe(`Workspace path of the threat model (default ${SECURITY_THREAT_MODEL_DEFAULT_PATH})`);
const ledgerPathField = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe(`Workspace path of the findings ledger (default ${SECURITY_FINDINGS_DEFAULT_PATH})`);

// ---------------- security_trace ----------------

export const SecurityTraceInputSchema = z
  .object({
    threat_model: threatModelPathField,
    threat_id: idField.optional().describe("Trace only this threat"),
    revision: z.string().min(1).max(200).optional().describe("Trace the code at this commit (default: the working tree)"),
    file: z.string().min(1).max(4096).optional().describe("Trace to the function containing this file's line instead of the sink"),
    line: contractInteger().positive().optional(),
  })
  .strict();
export type SecurityTraceInput = z.infer<typeof SecurityTraceInputSchema>;
export const SecurityTraceInputJsonSchema = lazyToolJsonSchema(SecurityTraceInputSchema);

export const SecurityTraceOutputSchema = z
  .object({
    threatModel: z.string(),
    valid: z.boolean(),
    problems: z.array(z.string()),
    traces: z.array(
      z
        .object({ threatId: z.string(), entryPoint: z.string(), target: z.string(), reachability: SecurityReachabilitySchema })
        .strict(),
    ),
    filesIndexed: contractInteger().nonnegative(),
    functionsIndexed: contractInteger().nonnegative(),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityTraceOutput = z.infer<typeof SecurityTraceOutputSchema>;
export const SecurityTraceOutputJsonSchema = lazyToolJsonSchema(SecurityTraceOutputSchema);

// ---------------- security_history ----------------

export const SecurityHistoryInputSchema = z
  .object({
    from: z.string().min(1).max(200).optional().describe("Scan only commits after this one (incremental). Omit for the whole history"),
    to: z.string().min(1).max(200).optional().describe("Last commit to scan (default HEAD)"),
    max_commits: contractInteger().min(1).max(500).optional().describe("Most commits to scan (default 200)"),
  })
  .strict();
export type SecurityHistoryInput = z.infer<typeof SecurityHistoryInputSchema>;
export const SecurityHistoryInputJsonSchema = lazyToolJsonSchema(SecurityHistoryInputSchema);

export const SecurityHistoryLeadSchema = z
  .object({
    commit: z.string(),
    file: z.string(),
    line: contractInteger().positive(),
    severity: z.enum(SECURITY_SCAN_SEVERITIES),
    rule: z.string(),
    message: z.string(),
    snippet: z.string(),
    fingerprint: z.string(),
  })
  .strict();
export type SecurityHistoryLead = z.infer<typeof SecurityHistoryLeadSchema>;

export const SecurityHistoryOutputSchema = z
  .object({
    mode: z.enum(["history", "incremental"]),
    from: z.string().optional(),
    to: z.string(),
    commitsScanned: contractInteger().nonnegative(),
    mergeCommitsSkipped: contractInteger().nonnegative(),
    truncated: z.boolean(),
    leads: z.array(SecurityHistoryLeadSchema),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityHistoryOutput = z.infer<typeof SecurityHistoryOutputSchema>;
export const SecurityHistoryOutputJsonSchema = lazyToolJsonSchema(SecurityHistoryOutputSchema);

// ---------------- security_finding ----------------

export const SECURITY_FINDING_ACTIONS = ["record", "propose_patch", "export_sarif", "import_sarif"] as const;

export const SecurityFindingInputSchema = z
  .object({
    action: z.enum(SECURITY_FINDING_ACTIONS),
    ledger: ledgerPathField,
    threat_model: threatModelPathField,
    threat_id: idField.optional().describe("record: the threat the finding belongs to"),
    file: z.string().min(1).max(4096).optional().describe("record: file relative to the repository root"),
    line: contractInteger().positive().optional().describe("record: line in that file at revision"),
    revision: z.string().min(1).max(200).optional().describe("record: commit the finding is bound to (default HEAD)"),
    title: z.string().min(1).max(200).optional(),
    message: z.string().min(1).max(2000).optional(),
    // "user" is not accepted from a tool call: the model cannot say that the user reported a finding.
    origin: z.enum(["model", "scanner", "history"]).optional().describe("record: who found it (default model)"),
    rule: z.string().min(1).max(200).optional(),
    fingerprint: z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN).optional(),
    introduced_in: z.string().min(1).max(200).optional().describe("record: commit that introduced the line (from security_history)"),
    finding_id: z.string().regex(SECURITY_FINDING_ID_PATTERN).optional().describe("propose_patch: the finding"),
    patch: z.string().min(1).max(SECURITY_PATCH_MAX_BYTES).optional().describe("propose_patch: unified diff with a/ and b/ paths"),
    sarif: z.string().min(1).max(1024).optional().describe("export_sarif/import_sarif: workspace path of the SARIF file"),
    finding_ids: z.array(z.string().regex(SECURITY_FINDING_ID_PATTERN)).max(1000).optional().describe("export_sarif: only these findings"),
  })
  .strict();
export type SecurityFindingInput = z.infer<typeof SecurityFindingInputSchema>;
export const SecurityFindingInputJsonSchema = lazyToolJsonSchema(SecurityFindingInputSchema);

export const SecurityFindingOutputSchema = z
  .object({
    action: z.enum(SECURITY_FINDING_ACTIONS),
    ledger: z.string(),
    findings: z.array(SecurityFindingSummarySchema),
    sarif: z.string().optional(),
    imported: contractInteger().nonnegative().optional(),
    skipped: contractInteger().nonnegative().optional(),
    exported: contractInteger().nonnegative().optional(),
    reachability: SecurityReachabilitySchema.optional(),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityFindingOutput = z.infer<typeof SecurityFindingOutputSchema>;
export const SecurityFindingOutputJsonSchema = lazyToolJsonSchema(SecurityFindingOutputSchema);

// ---------------- security_validate ----------------

export const SecurityValidateInputSchema = z
  .object({
    finding_id: z.string().regex(SECURITY_FINDING_ID_PATTERN),
    mode: z
      .enum(["reproduce", "patch", "repair"])
      .describe("reproduce: run the reproduction; patch: retest with the proposed patch applied; repair: verify the fix at a later commit"),
    revision: z.string().min(1).max(200).optional().describe("Commit to export (default: the finding's; required for repair)"),
    threat_model: threatModelPathField,
    ledger: ledgerPathField,
  })
  .strict();
export type SecurityValidateInput = z.infer<typeof SecurityValidateInputSchema>;
export const SecurityValidateInputJsonSchema = lazyToolJsonSchema(SecurityValidateInputSchema);

export const SecurityValidateOutputSchema = z
  .object({
    finding: SecurityFindingSummarySchema,
    stateBefore: z.enum(SECURITY_FINDING_STATES),
    validation: SecurityValidationRecordSchema,
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityValidateOutput = z.infer<typeof SecurityValidateOutputSchema>;
export const SecurityValidateOutputJsonSchema = lazyToolJsonSchema(SecurityValidateOutputSchema);

// ---------------- security_review ----------------

export const SecurityReviewInputSchema = z
  .object({
    finding_id: z.string().regex(SECURITY_FINDING_ID_PATTERN),
    decision: z.enum(SECURITY_REVIEW_DECISIONS),
    note: z.string().min(1).max(1000).optional().describe("Why (required for dismiss)"),
    ledger: ledgerPathField,
  })
  .strict();
export type SecurityReviewInput = z.infer<typeof SecurityReviewInputSchema>;
export const SecurityReviewInputJsonSchema = lazyToolJsonSchema(SecurityReviewInputSchema);

export const SecurityReviewOutputSchema = z
  .object({
    finding: SecurityFindingSummarySchema,
    review: SecurityReviewRecordSchema,
  })
  .strict();
export type SecurityReviewOutput = z.infer<typeof SecurityReviewOutputSchema>;
export const SecurityReviewOutputJsonSchema = lazyToolJsonSchema(SecurityReviewOutputSchema);
