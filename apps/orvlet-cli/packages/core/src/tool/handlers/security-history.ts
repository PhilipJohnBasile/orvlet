// ============================================================
// security_history — history and incremental scans of Git commits with the security_scan rules
// (specs/security-finding-validation.md). Read-only; every lead names the commit that added it.
// ============================================================

import {
  SECURITY_HISTORY_TOOL_NAME,
  SecurityHistoryInputJsonSchema,
  SecurityHistoryInputSchema,
  SecurityHistoryOutputJsonSchema,
  SecurityHistoryOutputSchema,
  type SecurityHistoryLead,
  type SecurityHistoryOutput,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { fingerprintFindings } from "../security-scan/baseline.js";
import { scanText } from "../security-scan/rules.js";
import { resolveCommit } from "../security-validation/files.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";
import { parseAddedLines } from "./security-scan.js";

const DEFAULT_MAX_COMMITS = 200;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);
const LEAD_NOTE = "History leads are regex hits on the lines each commit added: scanner evidence only, not validated exploitation.";

const DESCRIPTION = [
  "Scans Git history with the security_scan rules, one commit at a time, only the lines each commit added. Without",
  "from: every commit reachable from to (default HEAD), the history scan. With from: only commits after from, the",
  "incremental result. Each lead names the commit that introduced it. Read-only. Leads are not validated findings;",
  "record them with security_finding and reproduce them with security_validate.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

function skippedPath(file: string): boolean {
  return file.split("/").slice(0, -1).some((segment) => SKIPPED_FOLDERS.has(segment)) || isSecretFilePath(file);
}

const securityHistoryHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityHistoryInputSchema.parse(input);
  const maxCommits = parsed.max_commits ?? DEFAULT_MAX_COMMITS;
  const to = await resolveCommit(context, SECURITY_HISTORY_TOOL_NAME, parsed.to ?? "HEAD");
  if ("error" in to) return failure(to.error);
  let from: string | undefined;
  if (parsed.from) {
    const resolved = await resolveCommit(context, SECURITY_HISTORY_TOOL_NAME, parsed.from);
    if ("error" in resolved) return failure(resolved.error);
    from = resolved.commit;
  }
  const listed = await runReadOnlyGit(
    context,
    ["rev-list", "--reverse", "--topo-order", "--parents", from ? `${from}..${to.commit}` : to.commit],
    { toolName: SECURITY_HISTORY_TOOL_NAME, maxBytes: 16 * 1024 * 1024 },
  );
  if (!listed.ok) return failure(`The history could not be listed (${listed.message}).`);
  const commits: string[] = [];
  let merges = 0;
  for (const line of listed.stdout.split("\n")) {
    const ids = line.trim().split(/\s+/u).filter(Boolean);
    if (ids.length === 0) continue;
    if (ids.length > 2) {
      merges += 1;
      continue;
    }
    commits.push(ids[0]!);
  }
  // Newest commits are kept when there are too many: an incremental run cares about the latest.
  const truncated = commits.length > maxCommits;
  const scanned = truncated ? commits.slice(commits.length - maxCommits) : commits;
  const leads: SecurityHistoryLead[] = [];
  const notes: string[] = [];
  for (const [index, commit] of scanned.entries()) {
    if (context.abortSignal.aborted) break;
    if (index > 0 && index % 20 === 0) await new Promise<void>((done) => setImmediate(done));
    const diff = await runReadOnlyGit(
      context,
      ["diff-tree", "-r", "-p", "--root", "--relative", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", "--no-commit-id", commit],
      { toolName: SECURITY_HISTORY_TOOL_NAME, maxBytes: 16 * 1024 * 1024 },
    );
    if (!diff.ok) {
      notes.push(`Commit ${commit.slice(0, 12)} could not be read (${diff.message}).`);
      continue;
    }
    for (const [file, lines] of parseAddedLines(diff.stdout)) {
      if (lines.size === 0 || skippedPath(file)) continue;
      const content = await runReadOnlyGit(context, ["show", `${commit}:./${file}`], { toolName: SECURITY_HISTORY_TOOL_NAME, maxBytes: 1024 * 1024 });
      if (!content.ok || content.stdout.slice(0, 8192).includes("\0")) continue;
      for (const finding of fingerprintFindings(scanText(file, content.stdout, lines))) {
        leads.push({ commit, ...finding });
      }
    }
  }
  const output: SecurityHistoryOutput = {
    mode: from ? "incremental" : "history",
    ...(from ? { from } : {}),
    to: to.commit,
    commitsScanned: scanned.length,
    mergeCommitsSkipped: merges,
    truncated,
    leads,
    notes: [...notes, ...(truncated ? [`Only the newest ${maxCommits} commits were scanned.`] : [])],
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityHistoryOutputSchema.safeParse(output);
  if (!parsed.success) return "The history scan produced no readable result.";
  const data = parsed.data;
  const range = data.mode === "incremental" ? `${data.from!.slice(0, 12)}..${data.to.slice(0, 12)}` : `history up to ${data.to.slice(0, 12)}`;
  const lines = [`${data.mode === "incremental" ? "Incremental" : "History"} scan of ${data.commitsScanned} commit(s) (${range}): ${data.leads.length} lead(s).`];
  for (const lead of data.leads) {
    lines.push(`${lead.commit.slice(0, 12)} ${lead.file}:${lead.line} [${lead.severity}] ${lead.rule} — ${lead.message} (${lead.fingerprint})`, `    ${lead.snippet}`);
  }
  if (data.mergeCommitsSkipped > 0) lines.push(`${data.mergeCommitsSkipped} merge commit(s) skipped.`);
  lines.push(...data.notes, LEAD_NOTE);
  return lines.join("\n");
}

export const securityHistoryToolEntry: ToolEntry = {
  capability: "History and incremental security scans of Git commits",
  metadata: {
    name: SECURITY_HISTORY_TOOL_NAME,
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
  handler: securityHistoryHandler,
  formatModelContent,
  inputSchema: SecurityHistoryInputJsonSchema,
  outputSchema: SecurityHistoryOutputJsonSchema,
  runtimeInputSchema: SecurityHistoryInputSchema,
  runtimeOutputSchema: SecurityHistoryOutputSchema,
  permission: {
    permission: "read",
    reason: "security_history only reads Git history",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 200_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 300_000, maxMs: 300_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_history was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
