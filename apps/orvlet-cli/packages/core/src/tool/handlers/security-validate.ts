// ============================================================
// security_validate — reproduces a finding, retests a proposed patch or verifies a repair in an
// isolated copy of a pinned revision (specs/security-finding-validation.md). Runs the threat
// model's commands under the command sandbox with no network; asks like Bash.
// ============================================================

import {
  SECURITY_OUTPUT_TAIL_CHARS,
  SECURITY_VALIDATE_TOOL_NAME,
  SecurityValidateInputJsonSchema,
  SecurityValidateInputSchema,
  SecurityValidateOutputJsonSchema,
  SecurityValidateOutputSchema,
  type SecurityFindingRecord,
  type SecurityValidateOutput,
  type SecurityValidationRecord,
} from "@orvlet/contracts";
import { ledgerNotes, readLedger, readThreatModel, repositoryPrefix, resolveCommit, writeLedger } from "../security-validation/files.js";
import { outputTail, runIsolatedValidation, SANDBOX_DESCRIPTION } from "../security-validation/isolated-run.js";
import { sha256, stateAfterValidation, summarize, validationRefusal } from "../security-validation/ledger.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

const DEFAULT_TIMEOUT_SECONDS = 60;

const DESCRIPTION = [
  "Validates a recorded security finding by running its threat's reproduction command (from the threat model) in a",
  "fresh, isolated copy of a pinned commit, under the command sandbox with no network; the workspace is never",
  "changed. mode reproduce: at the finding's commit (or revision). mode patch: with the proposed patch applied,",
  "then the regression command. mode repair: at revision, the commit where the user applied the reviewed fix.",
  "Records the run and the resulting state in the ledger. Asks for approval like Bash.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

const securityValidateHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityValidateInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_validate needs file access in this session.");
  const model = await readThreatModel(context, parsed.threat_model);
  if ("error" in model) return failure(model.error);
  if (!model.ok) return failure(`The threat model is not valid: ${model.problems.join(" ")}`);
  const ledger = await readLedger(context, parsed.ledger, "write");
  if (!ledger.ok) return failure(ledger.error);
  const index = ledger.ledger.findings.findIndex((finding) => finding.id === parsed.finding_id);
  if (index < 0) return failure(`No finding ${parsed.finding_id} in ${ledger.path.shown}.`);
  const finding = ledger.ledger.findings[index]!;
  const refusal = validationRefusal(finding, parsed.mode, parsed.revision);
  if (refusal) return failure(refusal);
  const threat = model.model.threats.find((candidate) => candidate.id === finding.threatId);
  if (!threat) return failure(`The threat model no longer has the threat ${finding.threatId}.`);
  let commit = finding.revision;
  if (parsed.revision) {
    const resolved = await resolveCommit(context, SECURITY_VALIDATE_TOOL_NAME, parsed.revision);
    if ("error" in resolved) return failure(resolved.error);
    commit = resolved.commit;
  }
  if (parsed.mode === "repair" && commit === finding.revision) {
    return failure("A repair is verified at a later commit that contains the fix, not at the finding's own commit.");
  }
  const prefix = await repositoryPrefix(context, SECURITY_VALIDATE_TOOL_NAME);
  if ("error" in prefix) return failure(prefix.error);

  const started = Date.now();
  const run = await runIsolatedValidation(context, SECURITY_VALIDATE_TOOL_NAME, {
    commit,
    prefix: prefix.prefix,
    ...(parsed.mode !== "reproduce" && finding.patch
      ? { patch: { content: finding.patch.content, reverseCheckOnly: parsed.mode === "repair" } }
      : {}),
    reproduction: { command: threat.reproduction.command, timeoutMs: (threat.reproduction.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000 },
    ...(threat.regression && parsed.mode !== "reproduce"
      ? { regression: { command: threat.regression.command, timeoutMs: (threat.regression.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000 } }
      : {}),
  });
  const expectedExit = threat.reproduction.reproducedWhen.exitCode ?? 0;
  const marker = threat.reproduction.reproducedWhen.outputIncludes;
  const reproduction = run.reproduction;
  const reproduced = !!reproduction && !reproduction.timedOut && reproduction.exitCode === expectedExit && reproduction.output.includes(marker);
  const fullOutput = [run.setupOutput, reproduction?.output ?? "", run.regression?.output ?? ""].filter(Boolean).join("\n");
  const record: SecurityValidationRecord = {
    kind: parsed.mode === "reproduce" ? "reproduce" : parsed.mode === "patch" ? "patch_retest" : "repair_verify",
    revision: commit,
    ...(parsed.mode !== "reproduce" && finding.patch ? { patchSha256: finding.patch.sha256 } : {}),
    ...(run.patchApplied !== undefined ? { patchApplied: run.patchApplied } : {}),
    ...(run.reviewedPatchPresent !== undefined ? { reviewedPatchPresent: run.reviewedPatchPresent } : {}),
    command: threat.reproduction.command,
    exitCode: reproduction?.exitCode ?? null,
    timedOut: reproduction?.timedOut ?? false,
    reproduced,
    ...(run.regression
      ? {
          regression: {
            command: run.regression.command,
            exitCode: run.regression.exitCode,
            timedOut: run.regression.timedOut,
            passed: run.regression.exitCode === 0 && !run.regression.timedOut,
          },
        }
      : {}),
    ...(run.error ? { error: run.error } : !reproduction ? { error: "The reproduction did not run." } : {}),
    outputSha256: sha256(fullOutput),
    outputTail: outputTail(fullOutput, SECURITY_OUTPUT_TAIL_CHARS),
    durationMs: Date.now() - started,
    at: new Date().toISOString(),
    sandbox: SANDBOX_DESCRIPTION,
  };
  // The ledger is read again so a change made while the run took place is not lost.
  const fresh = await readLedger(context, parsed.ledger, "write");
  if (!fresh.ok) return failure(fresh.error);
  const freshIndex = fresh.ledger.findings.findIndex((candidate) => candidate.id === finding.id);
  if (freshIndex < 0) return failure(`${finding.id} disappeared from ${fresh.path.shown} during the run; the result was not recorded.`);
  const current = fresh.ledger.findings[freshIndex]!;
  const updated: SecurityFindingRecord = {
    ...current,
    state: stateAfterValidation(current, record),
    validations: [...current.validations, record].slice(-200),
    updatedAt: record.at,
  };
  const findings = [...fresh.ledger.findings];
  findings[freshIndex] = updated;
  const refused = await writeLedger(context, fresh, { version: 1, findings });
  if (refused) return failure(refused);
  const notes: string[] = [...ledgerNotes(fresh)];
  if (commit !== finding.revision && parsed.mode === "reproduce") notes.push("This run was at another commit than the finding's; it is recorded as evidence and does not change the state.");
  if (record.kind === "repair_verify" && record.reviewedPatchPresent === false) notes.push("The reviewed patch is not present as-is at this commit; the fix differs from the reviewed patch.");
  const output: SecurityValidateOutput = { finding: summarize(updated), stateBefore: current.state, validation: record, notes };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityValidateOutputSchema.safeParse(output);
  if (!parsed.success) return "The validation produced no readable result.";
  const { finding, stateBefore, validation, notes } = parsed.data;
  const lines = [
    `${validation.kind} of ${finding.id} at ${validation.revision.slice(0, 12)}: ${validation.error ? `error — ${validation.error}` : validation.reproduced ? "REPRODUCED" : "not reproduced"} (exit ${validation.exitCode ?? "none"}${validation.timedOut ? ", timed out" : ""}).`,
  ];
  if (validation.patchApplied !== undefined) lines.push(`Patch ${validation.patchSha256?.slice(0, 12)} applied: ${validation.patchApplied ? "yes" : "no"}.`);
  if (validation.reviewedPatchPresent !== undefined) lines.push(`Reviewed patch present at this commit: ${validation.reviewedPatchPresent ? "yes" : "no"}.`);
  if (validation.regression) lines.push(`Regression ${validation.regression.passed ? "passed" : "failed"} (exit ${validation.regression.exitCode ?? "none"}).`);
  lines.push(`State: ${stateBefore} -> ${finding.state}.`, `Ran in ${validation.sandbox}.`, ...notes, "Output tail:", validation.outputTail);
  return lines.join("\n");
}

export const securityValidateToolEntry: ToolEntry = {
  capability: "Reproduce security findings and retest patches in an isolated sandboxed copy",
  metadata: {
    name: SECURITY_VALIDATE_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 900_000,
    maxOutputBytes: 50_000,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityValidateHandler,
  formatModelContent,
  inputSchema: SecurityValidateInputJsonSchema,
  outputSchema: SecurityValidateOutputJsonSchema,
  runtimeInputSchema: SecurityValidateInputSchema,
  runtimeOutputSchema: SecurityValidateOutputSchema,
  permission: {
    permission: "execute",
    reason: "security_validate runs the threat model's reproduction and regression commands in a sandboxed copy",
    riskLevel: "high",
    sideEffectScope: "system",
    needsApproval: true,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 50_000, maxModelBytes: 20_000, strategy: "truncate", preview: { maxBytes: 20_000, direction: "head" } },
  timeout: { defaultMs: 900_000, maxMs: 900_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_validate was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
