// ============================================================
// security_triage — read-only triage of an existing security backlog (specs/security-workflows.md).
// Checks each input against the repository without changing it and returns one verdict per input.
// ============================================================

import {
  SECURITY_TRIAGE_TOOL_NAME,
  SecurityTriageInputJsonSchema,
  SecurityTriageInputSchema,
  SecurityTriageOutputJsonSchema,
  SecurityTriageOutputSchema,
  type SecurityTriageOutput,
} from "@orvlet/contracts";
import { failure } from "../security-workflow/common.js";
import { triageItems } from "../security-workflow/triage.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const DESCRIPTION = [
  "Read-only triage of an existing security backlog: SARIF results, CVE or GHSA ids (with the affected package and fixed",
  "version), scanner tickets or pasted claims. Each input is checked against the repository without changing it and gets",
  "one verdict - confirmed, ruled_out or undetermined - with evidence for and against. Heuristic: undetermined is the honest",
  "answer when nothing local settles it. Never edits files, the ledger or Git.",
].join(" ");

const securityTriageHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityTriageInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_triage needs file access in this session.");
  const { verdicts, notes } = await triageItems(context, parsed.items);
  const output: SecurityTriageOutput = {
    verdicts,
    confirmed: verdicts.filter((verdict) => verdict.verdict === "confirmed").length,
    ruledOut: verdicts.filter((verdict) => verdict.verdict === "ruled_out").length,
    undetermined: verdicts.filter((verdict) => verdict.verdict === "undetermined").length,
    notes,
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityTriageOutputSchema.safeParse(output);
  if (!parsed.success) return "The triage produced no readable result.";
  const data = parsed.data;
  const lines = [`Triage of ${data.verdicts.length} input(s): ${data.confirmed} confirmed, ${data.ruledOut} ruled out, ${data.undetermined} undetermined. Nothing in the repository was changed.`];
  for (const verdict of data.verdicts) {
    lines.push(`#${verdict.index + 1} [${verdict.kind}] ${verdict.input} => ${verdict.verdict}`);
    for (const item of verdict.evidenceFor) lines.push(`    for: ${item}`);
    for (const item of verdict.evidenceAgainst) lines.push(`    against: ${item}`);
  }
  lines.push(...data.notes, "Verdicts are heuristic checks of the repository, not a security audit.");
  return lines.join("\n");
}

export const securityTriageToolEntry: ToolEntry = {
  capability: "Read-only triage of a security backlog against the repository",
  metadata: {
    name: SECURITY_TRIAGE_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 120_000,
    maxOutputBytes: 200_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: securityTriageHandler,
  formatModelContent,
  inputSchema: SecurityTriageInputJsonSchema,
  outputSchema: SecurityTriageOutputJsonSchema,
  runtimeInputSchema: SecurityTriageInputSchema,
  runtimeOutputSchema: SecurityTriageOutputSchema,
  permission: {
    permission: "read",
    reason: "security_triage only reads repository files",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 200_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_triage was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
