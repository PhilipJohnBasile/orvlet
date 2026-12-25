// Security gate (specs/security-gate.md; ledger rows 1666 and 1667): the security_scan rules applied
// to texts the caller already read (staged blobs, a commit's files, the working tree), a severity
// gate with documented exit codes, and SARIF 2.1.0 output. Pure: no file system, Git or network.

import type { SecurityScanFinding, SecurityScanSeverity } from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { fingerprintFindings, type RawSecurityFinding } from "./baseline.js";
import { scanText } from "./rules.js";

export const SECURITY_GATE_SEVERITIES = ["high", "medium", "low"] as const;
export type SecurityGateThreshold = SecurityScanSeverity | "none";
/** Exit codes of `orvlet security scan` (specs/security-gate.md, "Exit codes"). */
export const SECURITY_GATE_EXIT = { pass: 0, findings: 1, error: 2 } as const;
export const SECURITY_SENSITIVE_FILE_RULE = "secret.sensitive-file";
export const SECURITY_REVIEW_RULE_PREFIX = "review.";

const SEVERITY_RANK: Readonly<Record<SecurityScanSeverity, number>> = { high: 0, medium: 1, low: 2 };

export interface SecurityGateFile {
  /** Repository-relative path with "/" separators. */
  path: string;
  /** The text to scan; absent for a file that is not read (a file that may contain secrets). */
  content?: string;
  /** Only these 1-based lines (added lines); absent means the whole file. */
  lines?: ReadonlySet<number>;
}

/** Whether a path names a file that may contain secrets (`.env`, key files…); such files are never read. */
export function isSensitiveSecurityGatePath(path: string): boolean {
  return isSecretFilePath(path);
}

/**
 * Scans already-read files. A file that may contain secrets is never read: when it is part of the
 * changes (`reportSensitiveFiles`), committing it is itself a high finding, reported by name only.
 */
export function scanSecurityGateFiles(
  files: readonly SecurityGateFile[],
  options: { reportSensitiveFiles: boolean },
): SecurityScanFinding[] {
  const raw: RawSecurityFinding[] = [];
  for (const file of files) {
    if (isSensitiveSecurityGatePath(file.path)) {
      if (options.reportSensitiveFiles) {
        raw.push({
          file: file.path,
          line: 1,
          severity: "high",
          rule: SECURITY_SENSITIVE_FILE_RULE,
          message: "A file that usually holds secrets is part of these changes; keep it out of version control.",
          snippet: "[file not read]",
          lineDigest: "sensitive-file",
        });
      }
      continue;
    }
    if (file.content === undefined) continue;
    raw.push(...scanText(file.path, file.content, file.lines));
  }
  return sortSecurityFindings(fingerprintFindings(raw));
}

export function sortSecurityFindings<T extends Pick<SecurityScanFinding, "severity" | "file" | "line">>(findings: readonly T[]): T[] {
  return [...findings].sort(
    (left, right) => SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] || left.file.localeCompare(right.file) || left.line - right.line,
  );
}

export function parseSecurityGateThreshold(value: string): SecurityGateThreshold | undefined {
  const normalized = value.trim().toLowerCase();
  return normalized === "none" || (SECURITY_GATE_SEVERITIES as readonly string[]).includes(normalized)
    ? (normalized as SecurityGateThreshold)
    : undefined;
}

/** Findings at or above the threshold; `none` never blocks. */
export function blockingSecurityFindings<T extends Pick<SecurityScanFinding, "severity">>(findings: readonly T[], threshold: SecurityGateThreshold): T[] {
  if (threshold === "none") return [];
  const limit = SEVERITY_RANK[threshold];
  return findings.filter((finding) => SEVERITY_RANK[finding.severity] <= limit);
}

export function securityGateCounts(findings: readonly Pick<SecurityScanFinding, "severity">[]): Record<SecurityScanSeverity, number> {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

const SARIF_LEVEL: Readonly<Record<SecurityScanSeverity, "error" | "warning" | "note">> = { high: "error", medium: "warning", low: "note" };
const SARIF_SCORE: Readonly<Record<SecurityScanSeverity, string>> = { high: "8.0", medium: "5.0", low: "2.0" };

export interface SecurityGateSarifInput {
  findings: readonly SecurityScanFinding[];
  toolVersion: string;
  /** Repository-relative scan description for the run's properties ("staged changes"). */
  source: string;
}

/**
 * SARIF 2.1.0: one run, one result per finding with its rule, level, location, redacted snippet and
 * the scan fingerprint under `partialFingerprints["orvletScan/v1"]`. Locations are relative to
 * `%SRCROOT%`. No secret value is present: snippets are already redacted.
 */
export function securityGateSarif(input: SecurityGateSarifInput): Record<string, unknown> {
  const messages = new Map<string, { message: string; severity: SecurityScanSeverity }>();
  for (const finding of input.findings) if (!messages.has(finding.rule)) messages.set(finding.rule, { message: finding.message, severity: finding.severity });
  const ruleIds = [...messages.keys()].sort();
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Orvlet security scan",
            version: input.toolVersion,
            rules: ruleIds.map((id) => {
              const entry = messages.get(id)!;
              return {
                id,
                name: id,
                shortDescription: { text: id.startsWith(SECURITY_REVIEW_RULE_PREFIX) ? "Model security review finding" : id },
                fullDescription: { text: id.startsWith(SECURITY_REVIEW_RULE_PREFIX) ? "A finding of the local model security review." : entry.message },
                defaultConfiguration: { level: SARIF_LEVEL[entry.severity] },
                properties: { "security-severity": SARIF_SCORE[entry.severity], tags: ["security"] },
              };
            }),
          },
        },
        originalUriBaseIds: { SRCROOT: { description: { text: "The repository root" } } },
        properties: { source: input.source },
        results: input.findings.map((finding) => ({
          ruleId: finding.rule,
          ruleIndex: ruleIds.indexOf(finding.rule),
          level: SARIF_LEVEL[finding.severity],
          message: { text: finding.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: finding.file, uriBaseId: "SRCROOT" },
                region: { startLine: finding.line, snippet: { text: finding.snippet } },
              },
            },
          ],
          partialFingerprints: { "orvletScan/v1": finding.fingerprint },
        })),
      },
    ],
  };
}

/** Validates the SARIF shape this command writes (used by tests and by `--format sarif` before writing). */
export function isSecurityGateSarif(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const log = value as { version?: unknown; runs?: unknown };
  if (log.version !== "2.1.0" || !Array.isArray(log.runs) || log.runs.length !== 1) return false;
  const run = log.runs[0] as { tool?: { driver?: { name?: unknown; rules?: unknown } }; results?: unknown };
  if (typeof run.tool?.driver?.name !== "string" || !Array.isArray(run.tool.driver.rules) || !Array.isArray(run.results)) return false;
  const rules = run.tool.driver.rules as Array<{ id?: unknown }>;
  return (run.results as Array<Record<string, unknown>>).every((result) => {
    const index = result.ruleIndex;
    const location = (result.locations as Array<{ physicalLocation?: { artifactLocation?: { uri?: unknown }; region?: { startLine?: unknown } } }> | undefined)?.[0];
    return (
      typeof result.ruleId === "string" &&
      typeof index === "number" &&
      rules[index]?.id === result.ruleId &&
      ["error", "warning", "note"].includes(String(result.level)) &&
      typeof (result.message as { text?: unknown } | undefined)?.text === "string" &&
      typeof location?.physicalLocation?.artifactLocation?.uri === "string" &&
      Number.isInteger(location.physicalLocation.region?.startLine)
    );
  });
}
