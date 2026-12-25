// ============================================================
// security_baseline — records the security baseline file (specs/security-scan.md, "Fingerprints
// and the baseline"). A workspace edit that asks like Edit on the baseline path.
// ============================================================

import { isAbsolute, relative, sep } from "node:path";
import {
  SECURITY_BASELINE_TOOL_NAME,
  SecurityBaselineInputJsonSchema,
  SecurityBaselineInputSchema,
  SecurityBaselineOutputJsonSchema,
  SecurityBaselineOutputSchema,
  type SecurityBaselineOutput,
} from "@orvlet/contracts";
import { isInside, resolveRealPath, toolTrace } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { mergeBaseline, readBaseline, resolveBaselinePath } from "../security-scan/baseline.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";
import { collectSecurityFindings } from "./security-scan.js";

const DESCRIPTION = [
  "Records the security baseline for security_scan: scans the workspace (like security_scan with scope workspace)",
  "and writes the baseline file with one entry per current finding, so later scans with that baseline list only new",
  "findings. Existing entries keep their status; dismiss marks fingerprints as not a problem (with note); false_positive records them as false-positive feedback that later scans count.",
  "Writes one workspace file and asks for approval like Edit.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

function insideWorkspace(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

const securityBaselineHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityBaselineInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_baseline needs file access in this session.");
  const path = resolveBaselinePath(context, parsed.baseline, "write");
  if (typeof path !== "string") return failure(path.error);
  const target = resolveWorkspacePath({
    inputPath: parsed.path?.trim() || ".",
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  if (!insideWorkspace(context.workspaceRoot, target)) return failure("security_baseline scans only inside the workspace.");
  // A symbolic link (for example a linked .orvlet folder) must not carry the write out of the
  // workspace, whatever the permission mode (specs/security-scan.md).
  const realRoot = await resolveRealPath(context.fileSystemPort, context.workspaceRoot, context.abortSignal);
  const realBaseline = await resolveRealPath(context.fileSystemPort, path, context.abortSignal);
  if (!isInside(realRoot, realBaseline) || realBaseline === realRoot) {
    return failure(`The baseline resolves outside the workspace through a symbolic link (${parsed.baseline}); nothing was written.`);
  }
  const shown = relative(context.workspaceRoot, path);
  const existing = await readBaseline(context, path, shown);
  if (existing.status === "invalid") {
    return failure(`${existing.message} Fix or remove ${shown} before recording a new baseline; it was not changed.`);
  }
  const collected = await collectSecurityFindings(context, { ...(parsed.path === undefined ? {} : { path: parsed.path }), scope: "workspace" });
  if ("result" in collected) return collected;
  if (collected.truncated) {
    return failure("The scan stopped at the file limit, so a baseline would be incomplete. Narrow path and try again.");
  }
  if (context.abortSignal.aborted) return failure("security_baseline was cancelled before the baseline was written.");
  const merged = mergeBaseline(existing.status === "compared" ? existing.file : undefined, collected.findings, parsed.dismiss ?? [], parsed.note, parsed.false_positive ?? []);
  if ("error" in merged) return failure(merged.error);
  await context.fileSystemPort.writeTextFile(
    { path, content: `${JSON.stringify(merged.file, null, 2)}\n`, createParents: true, atomic: true, trace: toolTrace(context) },
    { signal: context.abortSignal },
  );
  const output: SecurityBaselineOutput = {
    path: shown,
    entries: merged.file.findings.length,
    added: merged.added,
    kept: merged.kept,
    dismissed: merged.dismissed,
    dropped: merged.dropped,
    filesScanned: collected.filesScanned,
    notes: collected.notes,
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityBaselineOutputSchema.safeParse(output);
  if (!parsed.success) return "The baseline was not recorded.";
  const data = parsed.data;
  return [
    `Wrote ${data.path}: ${data.entries} entr${data.entries === 1 ? "y" : "ies"} (${data.added} added, ${data.kept} kept, ${data.dismissed} dismissed, ${data.dropped} no longer found and dropped) from ${data.filesScanned} scanned file(s).`,
    ...data.notes,
  ].join("\n");
}

export const securityBaselineToolEntry: ToolEntry = {
  capability: "Record the security scan baseline",
  metadata: {
    name: SECURITY_BASELINE_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 120_000,
    maxOutputBytes: 20_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityBaselineHandler,
  formatModelContent,
  inputSchema: SecurityBaselineInputJsonSchema,
  outputSchema: SecurityBaselineOutputJsonSchema,
  runtimeInputSchema: SecurityBaselineInputSchema,
  runtimeOutputSchema: SecurityBaselineOutputSchema,
  permission: {
    permission: "edit",
    reason: "security_baseline writes the baseline file in the workspace",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
    // Project rules written for Edit also cover the baseline file.
    ruleKey: "Edit",
  },
  resultBudget: { maxInlineBytes: 20_000, maxModelBytes: 20_000, strategy: "truncate", preview: { maxBytes: 20_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_baseline was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
