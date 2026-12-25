// ============================================================
// ResolveConflicts (specs/merge-conflicts.md), security_scan (specs/security-scan.md) and
// HashlineEdit (specs/hashline-edits.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { EditDiffHunkSchema } from "./edit.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const RESOLVE_CONFLICTS_TOOL_NAME = "ResolveConflicts";
export const SECURITY_SCAN_TOOL_NAME = "security_scan";
export const HASHLINE_EDIT_TOOL_NAME = "HashlineEdit";

// ---------------- ResolveConflicts ----------------

export const ResolveConflictsInputSchema = z
  .object({
    path: z
      .string()
      .optional()
      .describe("One conflicted file to show (default: every conflicted file of the workspace)"),
  })
  .strict();
export type ResolveConflictsInput = z.infer<typeof ResolveConflictsInputSchema>;
export const ResolveConflictsInputJsonSchema = lazyToolJsonSchema(ResolveConflictsInputSchema);

const ConflictHunkOutputSchema = z
  .object({
    index: contractInteger().nonnegative(),
    startLine: contractInteger().positive(),
    endLine: contractInteger().positive(),
    oursLabel: z.string(),
    theirsLabel: z.string(),
    ours: z.array(z.string()),
    theirs: z.array(z.string()),
    base: z.array(z.string()).nullable(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const ResolveConflictsOutputSchema = z
  .object({
    operation: z.enum(["merge", "rebase", "cherry-pick", "revert"]).nullable(),
    files: z.array(
      z
        .object({
          path: z.string(),
          status: z.enum(["text", "malformed", "binary", "too-large", "missing", "secret", "unreadable"]),
          reason: z.string().optional(),
          hunks: z.array(ConflictHunkOutputSchema),
          hunksOmitted: contractInteger().nonnegative().optional(),
        })
        .strict(),
    ),
    filesOmitted: contractInteger().nonnegative(),
  })
  .strict();
export type ResolveConflictsOutput = z.infer<typeof ResolveConflictsOutputSchema>;
export const ResolveConflictsOutputJsonSchema = lazyToolJsonSchema(ResolveConflictsOutputSchema);

// ---------------- security_scan ----------------

export const SECURITY_SCAN_SEVERITIES = ["high", "medium", "low"] as const;
export const SECURITY_FINDING_FINGERPRINT_PATTERN = /^[0-9a-f]{16}:\d{1,6}$/u;
export type SecurityScanSeverity = (typeof SECURITY_SCAN_SEVERITIES)[number];

export const SecurityScanInputSchema = z
  .object({
    path: z.string().optional().describe("File or folder to scan (default: the working directory)"),
    scope: z
      .enum(["workspace", "changes"])
      .optional()
      .describe('"workspace" (default): every file below path. "changes": only lines added by uncommitted changes'),
    max_findings: contractInteger().min(1).max(500).optional().describe("Most findings to return (default 100)"),
    baseline: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("Workspace path of a security baseline file (for example .orvlet/security-baseline.json); only findings not in it are listed"),
  })
  .strict();
export type SecurityScanInput = z.infer<typeof SecurityScanInputSchema>;
export const SecurityScanInputJsonSchema = lazyToolJsonSchema(SecurityScanInputSchema);

export const SecurityScanFindingSchema = z
  .object({
    file: z.string(),
    line: contractInteger().positive(),
    severity: z.enum(SECURITY_SCAN_SEVERITIES),
    rule: z.string(),
    message: z.string(),
    /** The matched line with secret values replaced by [redacted], at most 200 characters. */
    snippet: z.string(),
    /** Stable id: 16 hex digits of SHA-256 over rule, file and snippet, then `:<occurrence>`. */
    fingerprint: z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN),
  })
  .strict();
export type SecurityScanFinding = z.infer<typeof SecurityScanFindingSchema>;

export const SecurityScanBaselineSummarySchema = z
  .object({
    path: z.string(),
    /** `compared`: the file was read; `missing`: it does not exist yet; `invalid`: it could not be used. */
    status: z.enum(["compared", "missing", "invalid"]),
    /** Accepted baseline entries seen again (not listed). */
    known: contractInteger().nonnegative(),
    /** Dismissed baseline entries seen again (not listed). */
    dismissed: contractInteger().nonnegative(),
    /** Baseline entries not seen in this scan. */
    resolved: contractInteger().nonnegative(),
    /** Of the dismissed entries seen again, how many the user marked as false positives. */
    falsePositive: contractInteger().nonnegative().optional(),
    message: z.string().optional(),
  })
  .strict();
export type SecurityScanBaselineSummary = z.infer<typeof SecurityScanBaselineSummarySchema>;

export const SecurityScanSteeringSchema = z
  .object({
    /** Workspace-relative SECURITY.md files that applied to at least one scanned file. */
    files: z.array(z.string()),
    /** Findings left out because a SECURITY.md ignored their rule. */
    suppressedFindings: contractInteger().nonnegative(),
    /** Files left out because a SECURITY.md ignored their path. */
    ignoredFiles: contractInteger().nonnegative(),
    /** Findings whose severity a SECURITY.md changed. */
    adjustedFindings: contractInteger().nonnegative(),
    /** Free-text guidance lines from the SECURITY.md files, at most 20. */
    guidance: z.array(z.string()),
  })
  .strict();
export type SecurityScanSteering = z.infer<typeof SecurityScanSteeringSchema>;

export const SecurityScanOutputSchema = z
  .object({
    scope: z.enum(["workspace", "changes"]),
    /** With a baseline, only the new findings. */
    findings: z.array(SecurityScanFindingSchema),
    truncated: z.boolean(),
    filesScanned: contractInteger().nonnegative(),
    secretFilesSkipped: contractInteger().nonnegative(),
    skippedFiles: contractInteger().nonnegative(),
    /** Dependency advisories need offline data; none is bundled, so they are skipped. */
    advisories: z.literal("skipped"),
    notes: z.array(z.string()),
    baseline: SecurityScanBaselineSummarySchema.optional(),
    /** What the SECURITY.md files below the scanned folders changed (specs/security-scan.md, "Scoped SECURITY.md"). */
    steering: SecurityScanSteeringSchema.optional(),
  })
  .strict();
export type SecurityScanOutput = z.infer<typeof SecurityScanOutputSchema>;
export const SecurityScanOutputJsonSchema = lazyToolJsonSchema(SecurityScanOutputSchema);

// ---------------- security_baseline ----------------

export const SECURITY_BASELINE_TOOL_NAME = "security_baseline";
export const SECURITY_BASELINE_MAX_ENTRIES = 10_000;

/** One entry of a baseline file (specs/security-scan.md, "Fingerprints and the baseline"). */
export const SecurityBaselineEntrySchema = z
  .object({
    fingerprint: z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN),
    rule: z.string().max(200),
    file: z.string().max(4096),
    status: z.enum(["accepted", "dismissed"]),
    note: z.string().max(500).optional(),
    /** Set when the user recorded the finding as a false positive; later scans count it separately. */
    reason: z.literal("false_positive").optional(),
  })
  .strict();
export type SecurityBaselineEntry = z.infer<typeof SecurityBaselineEntrySchema>;

export const SecurityBaselineFileSchema = z
  .object({
    version: z.literal(1),
    findings: z.array(SecurityBaselineEntrySchema).max(SECURITY_BASELINE_MAX_ENTRIES),
  })
  .strict();
export type SecurityBaselineFile = z.infer<typeof SecurityBaselineFileSchema>;

export const SecurityBaselineInputSchema = z
  .object({
    baseline: z.string().min(1).max(1024).describe("Workspace path of the baseline file to write, for example .orvlet/security-baseline.json"),
    path: z.string().optional().describe("Folder or file to scan (default: the working directory)"),
    dismiss: z
      .array(z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN))
      .max(100)
      .optional()
      .describe("Fingerprints to mark as dismissed (not a problem)"),
    false_positive: z
      .array(z.string().regex(SECURITY_FINDING_FINGERPRINT_PATTERN))
      .max(100)
      .optional()
      .describe("Fingerprints to record as false positives (dismissed, and later scans count them as false-positive feedback)"),
    note: z.string().max(500).optional().describe("Why the dismissed findings are not a problem"),
  })
  .strict();
export type SecurityBaselineInput = z.infer<typeof SecurityBaselineInputSchema>;
export const SecurityBaselineInputJsonSchema = lazyToolJsonSchema(SecurityBaselineInputSchema);

export const SecurityBaselineOutputSchema = z
  .object({
    path: z.string(),
    entries: contractInteger().nonnegative(),
    added: contractInteger().nonnegative(),
    kept: contractInteger().nonnegative(),
    dismissed: contractInteger().nonnegative(),
    dropped: contractInteger().nonnegative(),
    filesScanned: contractInteger().nonnegative(),
    notes: z.array(z.string()),
  })
  .strict();
export type SecurityBaselineOutput = z.infer<typeof SecurityBaselineOutputSchema>;
export const SecurityBaselineOutputJsonSchema = lazyToolJsonSchema(SecurityBaselineOutputSchema);

// ---------------- HashlineEdit ----------------

export const HASHLINE_EDIT_MAX_EDITS = 100;
export const HASHLINE_EDIT_MAX_CONTENT_BYTES = 1024 * 1024;

const anchorField = z
  .string()
  .regex(/^\s*\d+:[0-9a-z]{3}\s*$/u, 'An anchor is "<line>:<hash>" from the hashline Read output, e.g. "12:k3f"');

export const HashlineEditOperationSchema = z
  .object({
    action: z
      .enum(["replace", "delete", "insert_before", "insert_after"])
      .describe("replace or delete the lines anchor..end_anchor; insert content before or after anchor"),
    anchor: anchorField.describe('First (or only) line, as "<line>:<hash>" from Read, e.g. "12:k3f"'),
    end_anchor: anchorField.optional().describe("Last line of the range for replace or delete (default: anchor)"),
    content: z
      .string()
      .optional()
      .describe("New text for replace and inserts, lines separated by \\n, without the <line>:<hash>| prefixes"),
  })
  .strict();
export type HashlineEditOperation = z.infer<typeof HashlineEditOperationSchema>;

export const HashlineEditInputSchema = z
  .object({
    file_path: z.string().describe("The file to change (relative to the working directory, or absolute)"),
    edits: z.array(HashlineEditOperationSchema).min(1).max(HASHLINE_EDIT_MAX_EDITS).describe("Edits, applied all or nothing"),
  })
  .strict();
export type HashlineEditInput = z.infer<typeof HashlineEditInputSchema>;
export const HashlineEditInputJsonSchema = lazyToolJsonSchema(HashlineEditInputSchema);

export const HashlineEditOutputSchema = z
  .object({
    filePath: z.string(),
    originalFile: z.string(),
    content: z.string(),
    structuredPatch: z.array(EditDiffHunkSchema),
    appliedEdits: contractInteger().nonnegative(),
    /** Anchors found at another line than the one named ("12 → 15"). */
    movedAnchors: z.array(z.string()),
    /** Hashline view of each edited region, for the model's next edit. */
    regions: z.array(z.string()),
  })
  .strict();
export type HashlineEditOutput = z.infer<typeof HashlineEditOutputSchema>;
export const HashlineEditOutputJsonSchema = lazyToolJsonSchema(HashlineEditOutputSchema);
