// ============================================================
// security_report — one self-contained vulnerability report per root cause, with a poc/ folder
// when proof files exist (specs/security-workflows.md). preview is read-only; write asks like Edit.
// ============================================================

import {
  SECURITY_REPORTS_DEFAULT_DIR,
  SECURITY_REPORT_TOOL_NAME,
  SecurityReportInputJsonSchema,
  SecurityReportInputSchema,
  SecurityReportOutputJsonSchema,
  SecurityReportOutputSchema,
  type SecurityReportOutput,
} from "@orvlet/contracts";
import { ledgerNotes, readLedger, readThreatModel, resolveSecurityFilePath } from "../security-validation/files.js";
import { failure, writeWorkspaceText } from "../security-workflow/common.js";
import { buildReport, groupFindings, pocTarget, proofFiles, reportFolder } from "../security-workflow/report.js";
import type { ToolEntry, ToolHandler, ToolRuntimePermissionCapability } from "../types.js";

const DESCRIPTION = [
  "Writes vulnerability reports from the findings ledger: findings are grouped by root cause and each group gets one",
  "self-contained report (source excerpts, verified versus unverified claims, how to reproduce) in its own folder, with a",
  "poc/ subfolder when the threat's reproduction names proof files that exist. action preview returns the reports and writes",
  "nothing; action write saves them under out_dir (default .orvlet/security-reports) and asks like Edit.",
].join(" ");

const securityReportHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityReportInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_report needs file access in this session.");
  const ledger = await readLedger(context, parsed.ledger, "read");
  if (!ledger.ok) return failure(ledger.error);
  const notes = ledgerNotes(ledger);
  const wanted = parsed.finding_ids ? new Set(parsed.finding_ids) : undefined;
  const findings = ledger.ledger.findings.filter((finding) => !wanted || wanted.has(finding.id));
  if (wanted) {
    const missing = [...wanted].filter((id) => !findings.some((finding) => finding.id === id));
    if (missing.length > 0) return failure(`No finding ${missing.join(", ")} in ${ledger.path.shown}.`);
  }
  if (findings.length === 0) return failure(`${ledger.path.shown} has no findings to report. Record findings with security_finding first.`);
  const model = await readThreatModel(context, parsed.threat_model);
  if ("error" in model) return failure(model.error);
  if (!model.ok) notes.push(`Threat model not used: ${model.problems[0] ?? "unavailable"} Groups use rule and folder instead of the threat's sink.`);
  const outDirResolved = await resolveSecurityFilePath(context, parsed.out_dir, SECURITY_REPORTS_DEFAULT_DIR, parsed.action === "write" ? "write" : "read");
  if ("error" in outDirResolved) return failure(outDirResolved.error);
  const groups = groupFindings(findings, model.ok ? model.model : undefined);
  const reports: SecurityReportOutput["reports"] = [];
  const filesWritten: string[] = [];
  for (const [index, group] of groups.entries()) {
    if (context.abortSignal.aborted) return failure("security_report was cancelled.");
    const folder = reportFolder(outDirResolved.shown, index, group);
    const poc = await proofFiles(context, group.threat);
    const built = await buildReport(context, group, poc);
    if (parsed.action === "write") {
      const written = await writeWorkspaceText(context, `${folder}/report.md`, built.markdown);
      if ("error" in written) return failure(written.error);
      filesWritten.push(written.shown);
      for (const file of poc) {
        const copied = await writeWorkspaceText(context, pocTarget(folder, file.path), file.content);
        if ("error" in copied) return failure(copied.error);
        filesWritten.push(copied.shown);
      }
    }
    reports.push({
      id: group.id,
      title: group.title,
      rootCause: group.rootCause,
      findingIds: group.findings.map((finding) => finding.id),
      verified: built.verified,
      unverified: built.unverified,
      pocFiles: poc.map((file) => file.path),
      folder,
      report: parsed.action === "write" ? built.markdown.slice(0, 4000) : built.markdown,
    });
  }
  const output: SecurityReportOutput = { action: parsed.action, reports, filesWritten, notes };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityReportOutputSchema.safeParse(output);
  if (!parsed.success) return "No report was produced.";
  const data = parsed.data;
  const lines = [
    data.action === "write"
      ? `Wrote ${data.filesWritten.length} file(s) for ${data.reports.length} vulnerability report(s):`
      : `Preview of ${data.reports.length} vulnerability report(s); nothing was written:`,
  ];
  for (const report of data.reports) {
    lines.push(`- ${report.folder}/report.md: ${report.title} (${report.findingIds.length} finding(s), ${report.verified} verified and ${report.unverified} unverified claim(s), ${report.pocFiles.length ? `poc/: ${report.pocFiles.join(", ")}` : "no poc/ folder"})`);
    if (data.action === "preview") lines.push("", report.report, "");
  }
  lines.push(...data.notes);
  return lines.join("\n");
}

function previewIsReadOnly(input: unknown): ToolRuntimePermissionCapability | undefined {
  if ((input as { action?: unknown } | null)?.action !== "preview") return undefined;
  return {
    readOnly: true,
    needsApproval: false,
    sideEffectScope: "none",
    riskLevel: "low",
    allowedInPlanMode: true,
    permission: { permission: "read", needsApproval: false, sideEffectScope: "none", riskLevel: "low" },
  };
}

export const securityReportToolEntry: ToolEntry = {
  capability: "Write vulnerability reports grouped by root cause",
  metadata: {
    name: SECURITY_REPORT_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 120_000,
    maxOutputBytes: 200_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityReportHandler,
  formatModelContent,
  inputSchema: SecurityReportInputJsonSchema,
  outputSchema: SecurityReportOutputJsonSchema,
  runtimeInputSchema: SecurityReportInputSchema,
  runtimeOutputSchema: SecurityReportOutputSchema,
  resolvePermissionCapability: previewIsReadOnly,
  permission: {
    permission: "edit",
    reason: "security_report writes report files in the workspace",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
    ruleKey: "Edit",
  },
  resultBudget: { maxInlineBytes: 200_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_report was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
