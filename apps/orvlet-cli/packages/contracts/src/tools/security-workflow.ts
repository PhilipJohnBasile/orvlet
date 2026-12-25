// ============================================================
// Security workflows (specs/security-workflows.md): security_triage, security_compare,
// security_report, security_hardening and security_export.
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { SECURITY_FINDING_ID_PATTERN } from "./security-validation.js";
import { SECURITY_SCAN_SEVERITIES } from "./workspace-inspection.js";

export const SECURITY_TRIAGE_TOOL_NAME = "security_triage";
export const SECURITY_COMPARE_TOOL_NAME = "security_compare";
export const SECURITY_REPORT_TOOL_NAME = "security_report";
export const SECURITY_HARDENING_TOOL_NAME = "security_hardening";
export const SECURITY_EXPORT_TOOL_NAME = "security_export";

export const SECURITY_TRIAGE_MAX_ITEMS = 50;
export const SECURITY_TRIAGE_MAX_SARIF_RESULTS = 200;
export const SECURITY_EXPORT_MAX_FINDINGS = 25;
export const SECURITY_REPORTS_DEFAULT_DIR = ".orvlet/security-reports";
export const SECURITY_HARDENING_PORTFOLIO_PATH = ".orvlet/security-hardening.md";
export const SECURITY_HARDENING_CHOICES_PATH = ".orvlet/security-hardening.json";
export const SECURITY_EXPORTS_RECORD_PATH = ".orvlet/security-exports.json";
export const SECURITY_EXPORTS_PAYLOAD_DIR = ".orvlet/security-exports";

const ledgerField = z.string().min(1).max(1024).optional().describe("Workspace path of the findings ledger (default .orvlet/security-findings.json)");
const findingIdField = z.string().regex(SECURITY_FINDING_ID_PATTERN);

// ---------------- security_triage ----------------

export const SECURITY_TRIAGE_KINDS = ["sarif", "advisory", "ticket", "claim"] as const;
export const SECURITY_TRIAGE_VERDICTS = ["confirmed", "ruled_out", "undetermined"] as const;
export type SecurityTriageVerdictValue = (typeof SECURITY_TRIAGE_VERDICTS)[number];

export const SecurityTriageItemSchema = z
  .object({
    kind: z.enum(SECURITY_TRIAGE_KINDS).describe("sarif: a SARIF file path; advisory: a CVE or GHSA id; ticket: a scanner ticket; claim: pasted text"),
    ref: z.string().min(1).max(8000).describe("SARIF file path, CVE/GHSA id, ticket id or title, or the pasted claim"),
    text: z.string().max(8000).optional().describe("Ticket body or extra detail naming files, lines or the vulnerability class"),
    package: z.string().min(1).max(200).optional().describe("advisory: the affected package name"),
    fixed_in: z.string().min(1).max(100).optional().describe("advisory: the first fixed version"),
    introduced_in: z.string().min(1).max(100).optional().describe("advisory: the first affected version"),
  })
  .strict();
export type SecurityTriageItem = z.infer<typeof SecurityTriageItemSchema>;

export const SecurityTriageInputSchema = z
  .object({ items: z.array(SecurityTriageItemSchema).min(1).max(SECURITY_TRIAGE_MAX_ITEMS) })
  .strict();
export type SecurityTriageInput = z.infer<typeof SecurityTriageInputSchema>;
export const SecurityTriageInputJsonSchema = lazyToolJsonSchema(SecurityTriageInputSchema);

export const SecurityTriageVerdictSchema = z
  .object({
    index: contractInteger().nonnegative(),
    kind: z.enum(SECURITY_TRIAGE_KINDS),
    input: z.string().max(500),
    verdict: z.enum(SECURITY_TRIAGE_VERDICTS),
    evidenceFor: z.array(z.string().max(600)).max(20),
    evidenceAgainst: z.array(z.string().max(600)).max(20),
  })
  .strict();
export type SecurityTriageVerdict = z.infer<typeof SecurityTriageVerdictSchema>;

export const SecurityTriageOutputSchema = z
  .object({
    verdicts: z.array(SecurityTriageVerdictSchema),
    confirmed: contractInteger().nonnegative(),
    ruledOut: contractInteger().nonnegative(),
    undetermined: contractInteger().nonnegative(),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityTriageOutput = z.infer<typeof SecurityTriageOutputSchema>;
export const SecurityTriageOutputJsonSchema = lazyToolJsonSchema(SecurityTriageOutputSchema);

// ---------------- security_compare ----------------

export const SecurityScanSourceSchema = z
  .object({
    kind: z.enum(["workspace", "revision", "baseline"]).describe("workspace: scan now; revision: scan a Git revision; baseline: read a baseline file"),
    value: z.string().min(1).max(1024).optional().describe("The revision (commit-ish) or baseline path; not used for workspace"),
  })
  .strict();
export type SecurityScanSource = z.infer<typeof SecurityScanSourceSchema>;

export const SecurityCompareInputSchema = z
  .object({
    base: SecurityScanSourceSchema,
    head: SecurityScanSourceSchema,
    path: z.string().optional().describe("Folder or file to scan for workspace and revision sources (default: the working directory)"),
    feedback: z.string().min(1).max(1024).optional().describe("Baseline file whose false-positive feedback is applied to both sides"),
  })
  .strict();
export type SecurityCompareInput = z.infer<typeof SecurityCompareInputSchema>;
export const SecurityCompareInputJsonSchema = lazyToolJsonSchema(SecurityCompareInputSchema);

export const SecurityCompareEntrySchema = z
  .object({
    fingerprint: z.string(),
    rule: z.string(),
    file: z.string(),
    line: contractInteger().positive().optional(),
    severity: z.enum(SECURITY_SCAN_SEVERITIES).optional(),
    snippet: z.string().optional(),
    /** The feedback baseline records this fingerprint as a false positive. */
    feedback: z.literal("false_positive").optional(),
  })
  .strict();
export type SecurityCompareEntry = z.infer<typeof SecurityCompareEntrySchema>;

export const SecurityCompareSideSchema = z
  .object({ label: z.string(), findings: contractInteger().nonnegative(), filesScanned: contractInteger().nonnegative().optional() })
  .strict();

export const SecurityCompareOutputSchema = z
  .object({
    base: SecurityCompareSideSchema,
    head: SecurityCompareSideSchema,
    onlyInBase: z.array(SecurityCompareEntrySchema),
    onlyInHead: z.array(SecurityCompareEntrySchema),
    inBoth: contractInteger().nonnegative(),
    inBothEntries: z.array(SecurityCompareEntrySchema),
    /** Fingerprints of either side that the feedback file records as false positives. */
    falsePositives: z.array(z.string()),
    truncated: z.boolean(),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityCompareOutput = z.infer<typeof SecurityCompareOutputSchema>;
export const SecurityCompareOutputJsonSchema = lazyToolJsonSchema(SecurityCompareOutputSchema);

// ---------------- security_report ----------------

export const SecurityReportInputSchema = z
  .object({
    action: z.enum(["preview", "write"]).describe("preview returns the reports and writes nothing; write saves them (asks like Edit)"),
    ledger: ledgerField,
    threat_model: z.string().min(1).max(1024).optional().describe("Workspace path of the threat model (default .orvlet/threat-model.json)"),
    out_dir: z.string().min(1).max(1024).optional().describe(`Workspace folder for the reports (default ${SECURITY_REPORTS_DEFAULT_DIR})`),
    finding_ids: z.array(findingIdField).max(200).optional().describe("Only these findings (default: every finding)"),
  })
  .strict();
export type SecurityReportInput = z.infer<typeof SecurityReportInputSchema>;
export const SecurityReportInputJsonSchema = lazyToolJsonSchema(SecurityReportInputSchema);

export const SecurityReportGroupSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    rootCause: z.string(),
    findingIds: z.array(z.string()),
    verified: contractInteger().nonnegative(),
    unverified: contractInteger().nonnegative(),
    pocFiles: z.array(z.string()),
    folder: z.string(),
    report: z.string().describe("The report's Markdown (preview) or its first 4000 characters (write)"),
  })
  .strict();

export const SecurityReportOutputSchema = z
  .object({
    action: z.enum(["preview", "write"]),
    reports: z.array(SecurityReportGroupSchema),
    filesWritten: z.array(z.string()),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityReportOutput = z.infer<typeof SecurityReportOutputSchema>;
export const SecurityReportOutputJsonSchema = lazyToolJsonSchema(SecurityReportOutputSchema);

// ---------------- security_hardening ----------------

const hardeningFindingSchema = z
  .object({
    file: z.string().min(1).max(4096),
    line: contractInteger().positive().optional(),
    rule: z.string().min(1).max(200),
    title: z.string().max(200).optional(),
  })
  .strict();

export const SecurityHardeningInputSchema = z
  .object({
    action: z.enum(["propose", "choose"]).describe("propose writes the portfolio; choose records the user's pick (always asks)"),
    ledger: ledgerField,
    findings: z.array(hardeningFindingSchema).max(200).optional().describe("Findings to harden against; default: the ledger's, else a security_scan of scan_path"),
    scan_path: z.string().optional().describe("Folder or file to scan when no findings are given"),
    write: z.boolean().optional().describe("propose: also write .orvlet/security-hardening.md (asks like Edit)"),
    group: z.string().min(1).max(100).optional().describe("choose: the group id from the portfolio"),
    option: z.string().min(1).max(100).optional().describe("choose: the option id from the portfolio"),
  })
  .strict();
export type SecurityHardeningInput = z.infer<typeof SecurityHardeningInputSchema>;
export const SecurityHardeningInputJsonSchema = lazyToolJsonSchema(SecurityHardeningInputSchema);

export const HARDENING_LEVELS = ["low", "medium", "high"] as const;
export const SecurityHardeningOptionSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    summary: z.string(),
    residualRisk: z.object({ level: z.enum(HARDENING_LEVELS), note: z.string() }).strict(),
    performance: z.object({ level: z.enum(HARDENING_LEVELS), note: z.string() }).strict(),
    compatibility: z.object({ level: z.enum(HARDENING_LEVELS), note: z.string() }).strict(),
    migrationCost: z.object({ level: z.enum(HARDENING_LEVELS), note: z.string() }).strict(),
    recommended: z.boolean(),
  })
  .strict();
export type SecurityHardeningOption = z.infer<typeof SecurityHardeningOptionSchema>;

export const SecurityHardeningGroupSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    findings: z.array(z.object({ file: z.string(), line: contractInteger().optional(), rule: z.string() }).strict()),
    options: z.array(SecurityHardeningOptionSchema),
  })
  .strict();
export type SecurityHardeningGroup = z.infer<typeof SecurityHardeningGroupSchema>;

export const SecurityHardeningOutputSchema = z
  .object({
    action: z.enum(["propose", "choose"]),
    groups: z.array(SecurityHardeningGroupSchema),
    portfolioPath: z.string().optional(),
    portfolio: z.string().optional(),
    chosen: z.array(z.object({ group: z.string(), option: z.string(), at: z.string() }).strict()),
    codeChanged: z.literal(false),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityHardeningOutput = z.infer<typeof SecurityHardeningOutputSchema>;
export const SecurityHardeningOutputJsonSchema = lazyToolJsonSchema(SecurityHardeningOutputSchema);

export const SecurityHardeningChoicesSchema = z
  .object({
    version: z.literal(1),
    choices: z
      .array(z.object({ group: z.string(), option: z.string(), at: z.string(), toolCallId: z.string().optional() }).strict())
      .max(100),
  })
  .strict();
export type SecurityHardeningChoices = z.infer<typeof SecurityHardeningChoicesSchema>;

// ---------------- security_export ----------------

export const SECURITY_EXPORT_DESTINATIONS = ["github", "linear", "jira", "github_advisory"] as const;
export type SecurityExportDestination = (typeof SECURITY_EXPORT_DESTINATIONS)[number];

export const SecurityExportInputSchema = z
  .object({
    action: z.enum(["preview", "create"]).describe("preview shows the exact payload and writes nothing; create always asks the user"),
    destination: z.enum(SECURITY_EXPORT_DESTINATIONS),
    target: z
      .string()
      .min(1)
      .max(200)
      .describe("github and github_advisory: owner/repo. linear: the team key. jira: the project key"),
    finding_ids: z.array(findingIdField).min(1).max(SECURITY_EXPORT_MAX_FINDINGS).describe("Up to 25 ledger findings"),
    ledger: ledgerField,
    existing_titles: z.array(z.string().max(300)).max(500).optional().describe("Titles of issues already in the destination, read with the user's own connector"),
    include_duplicates: z.boolean().optional().describe("Include findings that look like duplicates"),
    approved: z
      .array(z.object({ title: z.string().min(1).max(1100), body: z.string().min(1).max(65536) }).strict())
      .max(SECURITY_EXPORT_MAX_FINDINGS)
      .optional()
      .describe("create: the exact title and body of every item from the preview, in order; the user sees them in the approval"),
    advisory: z
      .object({
        ecosystem: z.enum(["npm", "pip", "go", "rust", "maven", "nuget", "rubygems", "composer", "swift", "actions", "erlang", "pub", "other"]),
        package: z.string().min(1).max(200),
        vulnerable_version_range: z.string().min(1).max(200).optional(),
        patched_versions: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional()
      .describe("github_advisory: the affected package"),
  })
  .strict();
export type SecurityExportInput = z.infer<typeof SecurityExportInputSchema>;
export const SecurityExportInputJsonSchema = lazyToolJsonSchema(SecurityExportInputSchema);

export const SecurityExportPayloadSchema = z
  .object({
    destination: z.enum(SECURITY_EXPORT_DESTINATIONS),
    target: z.string(),
    title: z.string(),
    body: z.string(),
    severity: z.enum(SECURITY_SCAN_SEVERITIES).optional(),
    findingIds: z.array(z.string()),
  })
  .strict();
export type SecurityExportPayload = z.infer<typeof SecurityExportPayloadSchema>;

export const SecurityExportOutputSchema = z
  .object({
    action: z.enum(["preview", "create"]),
    destination: z.enum(SECURITY_EXPORT_DESTINATIONS),
    target: z.string(),
    payloads: z.array(SecurityExportPayloadSchema),
    payloadSha256: z.string(),
    duplicates: z.array(z.object({ findingId: z.string(), reason: z.string() }).strict()),
    created: z.array(z.object({ title: z.string(), link: z.string().optional(), handoffFile: z.string().optional() }).strict()),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityExportOutput = z.infer<typeof SecurityExportOutputSchema>;
export const SecurityExportOutputJsonSchema = lazyToolJsonSchema(SecurityExportOutputSchema);

export const SecurityExportRecordSchema = z
  .object({
    version: z.literal(1),
    exports: z
      .array(
        z
          .object({
            findingId: z.string(),
            destination: z.string(),
            target: z.string(),
            payloadSha256: z.string(),
            link: z.string().optional(),
            handoffFile: z.string().optional(),
            at: z.string(),
          })
          .strict(),
      )
      .max(5000),
  })
  .strict();
export type SecurityExportRecord = z.infer<typeof SecurityExportRecordSchema>;
