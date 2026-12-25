// ============================================================
// security_compare — two scans of a repository side by side, with false-positive feedback
// (specs/security-workflows.md). Read-only.
// ============================================================

import {
  SECURITY_COMPARE_TOOL_NAME,
  SecurityCompareInputJsonSchema,
  SecurityCompareInputSchema,
  SecurityCompareOutputJsonSchema,
  SecurityCompareOutputSchema,
  type SecurityCompareOutput,
} from "@orvlet/contracts";
import { readBaseline, resolveBaselinePath } from "../security-scan/baseline.js";
import { compareSides, scanSide } from "../security-workflow/compare.js";
import { failure } from "../security-workflow/common.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const LIST_LIMIT = 200;
const DESCRIPTION = [
  "Compares two scans of the repository side by side. A side is workspace (scan now), revision (scan a Git revision) or",
  "baseline (a baseline file). Lists findings only in the base, only in the head and how many are in both, and marks",
  "fingerprints a feedback baseline records as false positives (recorded with security_baseline false_positive).",
  "Read-only; nothing is written.",
].join(" ");

const securityCompareHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityCompareInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_compare needs file access in this session.");
  const feedback = new Set<string>();
  const notes: string[] = [];
  if (parsed.feedback) {
    const path = resolveBaselinePath(context, parsed.feedback, "read");
    if (typeof path !== "string") return failure(path.error);
    const read = await readBaseline(context, path, parsed.feedback);
    if (read.status === "compared") {
      for (const entry of read.file.findings) if (entry.reason === "false_positive") feedback.add(entry.fingerprint);
    } else notes.push(`Feedback ${parsed.feedback}: ${read.status === "missing" ? "the file does not exist" : read.message}`);
  }
  const base = await scanSide(context, parsed.base, parsed.path);
  if ("result" in base) return base;
  const head = await scanSide(context, parsed.head, parsed.path);
  if ("result" in head) return head;
  const comparison = compareSides(base.entries, head.entries, feedback);
  const output: SecurityCompareOutput = {
    base: { label: base.label, findings: base.entries.length, ...(base.filesScanned === undefined ? {} : { filesScanned: base.filesScanned }) },
    head: { label: head.label, findings: head.entries.length, ...(head.filesScanned === undefined ? {} : { filesScanned: head.filesScanned }) },
    onlyInBase: comparison.onlyInBase.slice(0, LIST_LIMIT),
    onlyInHead: comparison.onlyInHead.slice(0, LIST_LIMIT),
    inBoth: comparison.inBothEntries.length,
    inBothEntries: comparison.inBothEntries.slice(0, LIST_LIMIT),
    falsePositives: comparison.falsePositives,
    truncated: base.truncated || head.truncated || comparison.onlyInBase.length > LIST_LIMIT || comparison.onlyInHead.length > LIST_LIMIT,
    notes: [...notes, ...base.notes, ...head.notes],
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityCompareOutputSchema.safeParse(output);
  if (!parsed.success) return "The comparison produced no readable result.";
  const data = parsed.data;
  const entry = (item: (typeof data.onlyInBase)[number]) =>
    `${item.file}${item.line ? `:${item.line}` : ""} ${item.rule}${item.severity ? ` [${item.severity}]` : ""} (${item.fingerprint})${item.feedback ? " - recorded as a false positive" : ""}`;
  const lines = [
    `Base: ${data.base.label} - ${data.base.findings} finding(s). Head: ${data.head.label} - ${data.head.findings} finding(s). In both: ${data.inBoth}.`,
    `Only in base (${data.onlyInBase.length}${data.truncated ? "+" : ""}, resolved or removed):`,
    ...data.onlyInBase.map((item) => `  - ${entry(item)}`),
    `Only in head (${data.onlyInHead.length}${data.truncated ? "+" : ""}, new):`,
    ...data.onlyInHead.map((item) => `  + ${entry(item)}`),
  ];
  if (data.falsePositives.length > 0) lines.push(`False-positive feedback applies to ${data.falsePositives.length} fingerprint(s) above.`);
  lines.push(...data.notes, "Findings are heuristic leads to review, not proof.");
  return lines.join("\n");
}

export const securityCompareToolEntry: ToolEntry = {
  capability: "Compare two security scans side by side",
  metadata: {
    name: SECURITY_COMPARE_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 300_000,
    maxOutputBytes: 200_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: securityCompareHandler,
  formatModelContent,
  inputSchema: SecurityCompareInputJsonSchema,
  outputSchema: SecurityCompareOutputJsonSchema,
  runtimeInputSchema: SecurityCompareInputSchema,
  runtimeOutputSchema: SecurityCompareOutputSchema,
  permission: {
    permission: "read",
    reason: "security_compare only reads files and Git history",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path", "input"],
    alwaysAllowPatternSources: ["path", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 200_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 300_000, maxMs: 300_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_compare was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
