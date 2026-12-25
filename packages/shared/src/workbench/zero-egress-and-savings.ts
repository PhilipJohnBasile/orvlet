// Pure-CPU Zero-Egress Verification Badge, Local Cloud-Savings Meter & Offline Local PR/Staged
// Review Planner (ledger row #3411).

import { isLoopbackHost, type NetworkAuditEntry } from "../offline-mode.js";
import {
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  type CloudModelRateCard,
} from "./cloud-savings-custom-rates.js";

// 1. Per-Session Zero-Egress Verification Badge Aggregator
export type ZeroEgressBadgeState = "verified_zero_egress" | "local_only_unverified" | "egress_observed";

export interface SessionEgressRecord extends NetworkAuditEntry {
  readonly sessionId?: string;
  readonly bytesSent?: number;
}

export interface ZeroEgressBadgeInput {
  readonly sessionId: string;
  readonly sessionStartedAtMs: number;
  readonly auditLoggingActive: boolean;
  readonly workOfflineEnforced: boolean;
  readonly records: readonly SessionEgressRecord[];
}

export interface ObservedEgressSummary {
  readonly time: number;
  readonly process: string;
  readonly host: string;
  readonly port?: number;
  readonly bytesSent: number;
  readonly reason: string;
}

export interface ZeroEgressBadgeReport {
  readonly sessionId: string;
  readonly state: ZeroEgressBadgeState;
  readonly badgeLabel: string;
  readonly workOfflineEnforced: boolean;
  readonly auditLoggingActive: boolean;
  readonly inspectedRecordCount: number;
  readonly loopbackEventCount: number;
  readonly blockedExternalAttemptCount: number;
  readonly observedEgressBytes: number;
  readonly observedEgressEvents: readonly ObservedEgressSummary[];
}

export function evaluateSessionZeroEgressBadge(input: ZeroEgressBadgeInput): ZeroEgressBadgeReport {
  let inspectedRecordCount = 0;
  let loopbackEventCount = 0;
  let blockedExternalAttemptCount = 0;
  let observedEgressBytes = 0;
  const observedEgressEvents: ObservedEgressSummary[] = [];

  for (const record of input.records) {
    if (record.time < input.sessionStartedAtMs) continue;
    if (record.sessionId !== undefined && record.sessionId !== input.sessionId) continue;
    inspectedRecordCount += 1;

    const nonLocalHandoff = record.handoff !== undefined && record.handoff.location !== "local";
    if (!nonLocalHandoff && isLoopbackHost(record.host)) {
      loopbackEventCount += 1;
      continue;
    }
    if (record.decision === "blocked") {
      blockedExternalAttemptCount += 1;
      continue;
    }
    const bytes = Math.max(0, record.bytesSent ?? 0);
    observedEgressBytes += bytes;
    observedEgressEvents.push({
      time: record.time,
      process: record.process,
      host: record.host,
      ...(record.port !== undefined ? { port: record.port } : {}),
      bytesSent: bytes,
      reason: nonLocalHandoff
        ? `Allowed non-local AI handoff (${record.handoff?.location ?? "unknown"}).`
        : "Allowed outbound connection to non-loopback host.",
    });
  }

  const state: ZeroEgressBadgeState =
    observedEgressEvents.length > 0 ? "egress_observed" : input.auditLoggingActive ? "verified_zero_egress" : "local_only_unverified";
  const badgeLabel =
    state === "egress_observed"
      ? `External egress observed (${observedEgressEvents.length} event${observedEgressEvents.length === 1 ? "" : "s"})`
      : state === "verified_zero_egress"
        ? "0 bytes sent off-Mac (verified)"
        : "Local only (audit log inactive)";

  return {
    sessionId: input.sessionId,
    state,
    badgeLabel,
    workOfflineEnforced: input.workOfflineEnforced,
    auditLoggingActive: input.auditLoggingActive,
    inspectedRecordCount,
    loopbackEventCount,
    blockedExternalAttemptCount,
    observedEgressBytes,
    observedEgressEvents,
  };
}

// 2. Local-vs-Cloud API Cost-Savings Meter
export {
  CUSTOM_CLOUD_RATE_CARD_ID,
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  MAX_CUSTOM_USD_PER_1M,
  buildCustomCloudRateCard,
  parseCustomUsdPer1M,
  resolveEffectiveCloudRateCard,
  type CloudModelRateCard,
  type CloudSavingsCustomRateOverride,
  type ParsedCustomUsdResult,
} from "./cloud-savings-custom-rates.js";

export interface LocalTokenUsageSample {
  readonly sessionId: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface CloudSavingsTotals {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly inputUsdSaved: number;
  readonly cachedInputUsdSaved: number;
  readonly outputUsdSaved: number;
  readonly totalUsdSaved: number;
}

export interface CloudSavingsMeterReport {
  readonly rateCardId: string;
  readonly rateCardLabel: string;
  readonly activeSessionId: string | null;
  readonly sessionTotals: CloudSavingsTotals;
  readonly cumulativeTotals: CloudSavingsTotals;
  readonly bySession: Readonly<Record<string, CloudSavingsTotals>>;
}

const clampNonNegative = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

export function computeCloudSavingsTotals(
  tokens: { readonly uncachedInputTokens: number; readonly cachedInputTokens: number; readonly outputTokens: number },
  rateCard: CloudModelRateCard,
): CloudSavingsTotals {
  const uncachedInputTokens = Math.trunc(clampNonNegative(tokens.uncachedInputTokens));
  const cachedInputTokens = Math.trunc(clampNonNegative(tokens.cachedInputTokens));
  const outputTokens = Math.trunc(clampNonNegative(tokens.outputTokens));
  const inputUsdSaved = roundUsd((uncachedInputTokens / 1_000_000) * clampNonNegative(rateCard.inputUsdPer1M));
  const cachedInputUsdSaved = roundUsd((cachedInputTokens / 1_000_000) * clampNonNegative(rateCard.cachedInputUsdPer1M));
  const outputUsdSaved = roundUsd((outputTokens / 1_000_000) * clampNonNegative(rateCard.outputUsdPer1M));
  return {
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: uncachedInputTokens + cachedInputTokens + outputTokens,
    inputUsdSaved,
    cachedInputUsdSaved,
    outputUsdSaved,
    totalUsdSaved: roundUsd(inputUsdSaved + cachedInputUsdSaved + outputUsdSaved),
  };
}

export function aggregateCloudSavingsMeter(
  samples: readonly LocalTokenUsageSample[],
  rateCard: CloudModelRateCard,
  activeSessionId?: string,
): CloudSavingsMeterReport {
  const buckets = new Map<string, { uncachedInputTokens: number; cachedInputTokens: number; outputTokens: number }>();
  let totalUncached = 0;
  let totalCached = 0;
  let totalOutput = 0;

  for (const sample of samples) {
    const u = Math.trunc(clampNonNegative(sample.uncachedInputTokens));
    const c = Math.trunc(clampNonNegative(sample.cachedInputTokens));
    const o = Math.trunc(clampNonNegative(sample.outputTokens));
    totalUncached += u;
    totalCached += c;
    totalOutput += o;
    const prev = buckets.get(sample.sessionId) ?? { uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    prev.uncachedInputTokens += u;
    prev.cachedInputTokens += c;
    prev.outputTokens += o;
    buckets.set(sample.sessionId, prev);
  }

  const bySession: Record<string, CloudSavingsTotals> = {};
  for (const [sid, counts] of buckets.entries()) bySession[sid] = computeCloudSavingsTotals(counts, rateCard);
  const emptyTotals = computeCloudSavingsTotals({ uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, rateCard);
  return {
    rateCardId: rateCard.id,
    rateCardLabel: rateCard.label,
    activeSessionId: activeSessionId ?? null,
    sessionTotals: activeSessionId ? (bySession[activeSessionId] ?? emptyTotals) : emptyTotals,
    cumulativeTotals: computeCloudSavingsTotals({ uncachedInputTokens: totalUncached, cachedInputTokens: totalCached, outputTokens: totalOutput }, rateCard),
    bySession,
  };
}

// 3. Offline Pre-Commit / Local PR Review Planner (`orvlet review --staged` / `--branch`)
export type OfflineReviewMode = "staged" | "branch";
export type OfflineReviewSeverity = "error" | "warning" | "info";
export type OfflineReviewRuleId = "secret_leak" | "merge_conflict_marker" | "debug_statement" | "todo_marker" | "oversized_hunk";

export interface DiffLineEntry {
  readonly lineNumber: number;
  readonly text: string;
}

export interface ParsedDiffHunk {
  readonly filePath: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly addedLines: readonly DiffLineEntry[];
  readonly removedLines: readonly DiffLineEntry[];
  readonly truncated: boolean;
}

export interface ParsedUnifiedDiff {
  readonly hunks: readonly ParsedDiffHunk[];
  readonly truncatedHunkCount: number;
  readonly binaryFiles: readonly string[];
}

export interface OfflineReviewFinding {
  readonly rule: OfflineReviewRuleId;
  readonly severity: OfflineReviewSeverity;
  readonly filePath: string;
  readonly lineNumber: number;
  readonly message: string;
  readonly excerpt: string;
}

export interface OfflineReviewReport {
  readonly mode: OfflineReviewMode;
  readonly targetRef?: string;
  readonly commandPreview: string;
  readonly exitCode: 0 | 1 | 2;
  readonly passed: boolean;
  readonly hunksReviewed: number;
  readonly truncatedHunks: number;
  readonly binaryFiles: readonly string[];
  readonly findings: readonly OfflineReviewFinding[];
  readonly counts: { readonly error: number; readonly warning: number; readonly info: number };
  readonly summary: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const SECRET_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/u },
  { label: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/u },
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u },
  { label: "API secret key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/u },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u },
];
const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/u;
const DEBUG_STATEMENT_RE = /\b(?:debugger\s*;|console\.log\s*\(|pdb\.set_trace\s*\(|binding\.pry\b)/u;
const TODO_MARKER_RE = /(?:\/\/|#|\/\*|\*)\s*(?:TODO|FIXME|XXX)\b/iu;

interface MutableHunk {
  filePath: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  addedLines: DiffLineEntry[];
  removedLines: DiffLineEntry[];
  oldCursor: number;
  newCursor: number;
  lineCount: number;
  truncated: boolean;
}

export function parseUnifiedGitDiff(
  diffText: string,
  options: { readonly maxHunks?: number; readonly maxLinesPerHunk?: number } = {},
): ParsedUnifiedDiff {
  const maxHunks = Math.max(1, Math.trunc(options.maxHunks ?? 200));
  const maxLinesPerHunk = Math.max(1, Math.trunc(options.maxLinesPerHunk ?? 500));
  const hunks: ParsedDiffHunk[] = [];
  const binaryFiles: string[] = [];
  let truncatedHunkCount = 0;
  let currentFile = "unknown";
  let active: MutableHunk | null = null;

  const flush = (): void => {
    if (!active) return;
    if (hunks.length < maxHunks) {
      const { filePath, oldStart, oldLines, newStart, newLines, addedLines, removedLines, truncated } = active;
      hunks.push({ filePath, oldStart, oldLines, newStart, newLines, addedLines, removedLines, truncated });
    } else truncatedHunkCount += 1;
    active = null;
  };

  for (const line of diffText.replace(/\r\n?/gu, "\n").split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/.+ b\/(.+)$/u.exec(line);
      if (match?.[1]) currentFile = match[1];
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target !== "/dev/null") currentFile = target.startsWith("b/") ? target.slice(2) : target;
    } else if (line.startsWith("Binary files ")) {
      binaryFiles.push(currentFile);
    } else {
      const header = HUNK_HEADER_RE.exec(line);
      if (header) {
        flush();
        const oldStart = Number(header[1]);
        const newStart = Number(header[3]);
        active = {
          filePath: currentFile,
          oldStart,
          oldLines: header[2] !== undefined ? Number(header[2]) : 1,
          newStart,
          newLines: header[4] !== undefined ? Number(header[4]) : 1,
          addedLines: [],
          removedLines: [],
          oldCursor: oldStart,
          newCursor: newStart,
          lineCount: 0,
          truncated: false,
        };
      } else if (active && line.startsWith("+") && !line.startsWith("+++")) {
        if (active.lineCount < maxLinesPerHunk) active.addedLines.push({ lineNumber: active.newCursor, text: line.slice(1) });
        else active.truncated = true;
        active.newCursor += 1;
        active.lineCount += 1;
      } else if (active && line.startsWith("-") && !line.startsWith("---")) {
        if (active.lineCount < maxLinesPerHunk) active.removedLines.push({ lineNumber: active.oldCursor, text: line.slice(1) });
        else active.truncated = true;
        active.oldCursor += 1;
        active.lineCount += 1;
      } else if (active && line.startsWith(" ")) {
        active.oldCursor += 1;
        active.newCursor += 1;
        active.lineCount += 1;
      }
    }
  }
  flush();
  return { hunks, truncatedHunkCount, binaryFiles };
}

function redactSecretExcerpt(text: string): string {
  let masked = text.trim();
  for (const { regex } of SECRET_PATTERNS) masked = masked.replace(regex, "[REDACTED_SECRET]");
  return masked.slice(0, 120);
}

export function runOfflineDiffReview(input: {
  readonly mode: OfflineReviewMode;
  readonly targetRef?: string;
  readonly diffText: string;
  readonly maxHunks?: number;
  readonly maxLinesPerHunk?: number;
  readonly failOnWarnings?: boolean;
}): OfflineReviewReport {
  const parsed = parseUnifiedGitDiff(input.diffText, {
    ...(input.maxHunks !== undefined ? { maxHunks: input.maxHunks } : {}),
    ...(input.maxLinesPerHunk !== undefined ? { maxLinesPerHunk: input.maxLinesPerHunk } : {}),
  });
  const findings: OfflineReviewFinding[] = [];

  for (const hunk of parsed.hunks) {
    if (hunk.truncated) {
      findings.push({
        rule: "oversized_hunk",
        severity: "warning",
        filePath: hunk.filePath,
        lineNumber: hunk.newStart,
        message: "Hunk exceeded offline review line cap and was bounded for deterministic CPU inspection.",
        excerpt: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      });
    }
    for (const added of hunk.addedLines) {
      for (const secretPattern of SECRET_PATTERNS) {
        if (secretPattern.regex.test(added.text)) {
          findings.push({ rule: "secret_leak", severity: "error", filePath: hunk.filePath, lineNumber: added.lineNumber, message: `Potential ${secretPattern.label} detected in added diff line.`, excerpt: redactSecretExcerpt(added.text) });
          break;
        }
      }
      if (CONFLICT_MARKER_RE.test(added.text)) {
        findings.push({ rule: "merge_conflict_marker", severity: "error", filePath: hunk.filePath, lineNumber: added.lineNumber, message: "Unresolved Git merge conflict marker detected.", excerpt: added.text.trim().slice(0, 80) });
      }
      if (DEBUG_STATEMENT_RE.test(added.text)) {
        findings.push({ rule: "debug_statement", severity: "warning", filePath: hunk.filePath, lineNumber: added.lineNumber, message: "Debug statement detected in added code.", excerpt: added.text.trim().slice(0, 120) });
      }
      if (TODO_MARKER_RE.test(added.text)) {
        findings.push({ rule: "todo_marker", severity: "info", filePath: hunk.filePath, lineNumber: added.lineNumber, message: "TODO/FIXME comment added in diff.", excerpt: added.text.trim().slice(0, 120) });
      }
    }
  }

  const counts = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  const exitCode: 0 | 1 | 2 = counts.error > 0 ? 2 : input.failOnWarnings && counts.warning > 0 ? 1 : 0;
  const passed = exitCode === 0;
  const commandPreview = input.mode === "staged" ? "orvlet review --staged" : `orvlet review --branch ${input.targetRef?.trim() || "HEAD"}`;
  const summary = passed
    ? `Offline review passed (${parsed.hunks.length} hunks, ${counts.warning} warnings, ${counts.info} info).`
    : `Offline review blocked (exit ${exitCode}: ${counts.error} errors, ${counts.warning} warnings, ${counts.info} info).`;

  return {
    mode: input.mode,
    ...(input.targetRef ? { targetRef: input.targetRef } : {}),
    commandPreview,
    exitCode,
    passed,
    hunksReviewed: parsed.hunks.length,
    truncatedHunks: parsed.truncatedHunkCount,
    binaryFiles: parsed.binaryFiles,
    findings,
    counts,
    summary,
  };
}
