// Issue and advisory payloads for security_export (specs/security-workflows.md, "security_export").
// Pure construction plus the duplicate check; nothing is sent from here.

import type { SecurityExportDestination, SecurityExportInput, SecurityExportPayload, SecurityExportRecord, SecurityFindingRecord } from "@orvlet/contracts";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { claimsOf } from "./report.js";
import { sha256Hex } from "./common.js";

export type ExportRecord = SecurityExportRecord;

const TARGET_PATTERNS: Record<SecurityExportDestination, { pattern: RegExp; hint: string }> = {
  github: { pattern: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, hint: "owner/repo" },
  github_advisory: { pattern: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, hint: "owner/repo" },
  linear: { pattern: /^[A-Za-z][A-Za-z0-9]{0,9}$/u, hint: "a Linear team key such as ENG" },
  jira: { pattern: /^[A-Z][A-Z0-9_]{1,9}$/u, hint: "a Jira project key such as SEC" },
};

export function targetProblem(destination: SecurityExportDestination, target: string): string | undefined {
  const rule = TARGET_PATTERNS[destination];
  return rule.pattern.test(target) ? undefined : `target for ${destination} must be ${rule.hint}.`;
}

const SEVERITY_OF_STATE: Record<SecurityFindingRecord["state"], "high" | "medium" | "low"> = {
  repair_verified: "high",
  patch_reviewed: "high",
  patch_retested: "high",
  patch_proposed: "high",
  reproduced: "high",
  candidate: "medium",
  not_reproduced: "low",
  dismissed: "low",
};

function issueTitle(finding: SecurityFindingRecord): string {
  return redactSecretText(`${finding.title} (${finding.file}:${finding.line})`).slice(0, 240);
}

function issueBody(finding: SecurityFindingRecord): string {
  const claims = claimsOf(finding);
  const lines = [
    redactSecretText(finding.message),
    "",
    `**Location:** \`${finding.file}:${finding.line}\` at revision \`${finding.revision.slice(0, 12)}\``,
    `**Finding state:** ${finding.state} (recorded by ${finding.origin}${finding.rule ? `, rule ${finding.rule}` : ""})`,
    "",
    "**Verified**",
    ...(claims.verified.length > 0 ? claims.verified.map((claim) => `- ${redactSecretText(claim)}`) : ["- Nothing has been reproduced or reviewed yet."]),
    "",
    "**Unverified**",
    ...(claims.unverified.length > 0 ? claims.unverified.map((claim) => `- ${redactSecretText(claim)}`) : ["- None."]),
    "",
    `_Orvlet finding ${finding.id}. A lead to review, not proof, unless listed under Verified._`,
  ];
  return lines.join("\n");
}

function advisoryPayload(findings: readonly SecurityFindingRecord[], input: SecurityExportInput): SecurityExportPayload | { error: string } {
  if (!input.advisory) return { error: "github_advisory needs advisory.ecosystem and advisory.package." };
  const summary = redactSecretText(findings.length === 1 ? findings[0]!.title : `${findings[0]!.title} and ${findings.length - 1} related finding(s)`).slice(0, 1024);
  const description = findings.map((finding) => issueBody(finding)).join("\n\n---\n\n");
  const severity = (["high", "medium", "low"] as const).find((level) => findings.some((finding) => SEVERITY_OF_STATE[finding.state] === level)) ?? "low";
  const body = {
    summary,
    description,
    severity,
    vulnerabilities: [
      {
        package: { ecosystem: input.advisory.ecosystem, name: input.advisory.package },
        ...(input.advisory.vulnerable_version_range ? { vulnerable_version_range: input.advisory.vulnerable_version_range } : {}),
        ...(input.advisory.patched_versions ? { patched_versions: input.advisory.patched_versions } : {}),
      },
    ],
  };
  return {
    destination: "github_advisory",
    target: input.target,
    title: summary,
    body: JSON.stringify(body, null, 2),
    severity,
    findingIds: findings.map((finding) => finding.id),
  };
}

export interface BuiltExport {
  payloads: SecurityExportPayload[];
  duplicates: { findingId: string; reason: string }[];
  payloadSha256: string;
}

function normalized(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

/** Payloads for the selected findings, with duplicates left out unless asked for. */
export function buildExport(findings: readonly SecurityFindingRecord[], input: SecurityExportInput, record: ExportRecord): BuiltExport | { error: string } {
  const problem = targetProblem(input.destination, input.target);
  if (problem) return { error: problem };
  const existing = new Set((input.existing_titles ?? []).map(normalized));
  const duplicates: BuiltExport["duplicates"] = [];
  const kept: SecurityFindingRecord[] = [];
  for (const finding of findings) {
    const previous = record.exports.find((entry) => entry.findingId === finding.id && entry.destination === input.destination && entry.target === input.target);
    const title = normalized(issueTitle(finding));
    const titled = [...existing].find((candidate) => candidate === title || candidate.includes(finding.id.toLowerCase()) || candidate === normalized(finding.title));
    const reason = previous
      ? `already exported to ${input.destination} ${input.target} at ${previous.at}${previous.link ? ` (${previous.link})` : ""}`
      : titled
        ? `an existing issue titled "${titled.slice(0, 120)}" matches`
        : undefined;
    if (reason && !input.include_duplicates) duplicates.push({ findingId: finding.id, reason });
    else kept.push(finding);
  }
  let payloads: SecurityExportPayload[] = [];
  if (kept.length > 0) {
    if (input.destination === "github_advisory") {
      const advisory = advisoryPayload(kept, input);
      if ("error" in advisory) return advisory;
      payloads = [advisory];
    } else {
      payloads = kept.map((finding) => ({
        destination: input.destination,
        target: input.target,
        title: issueTitle(finding),
        body: issueBody(finding),
        severity: SEVERITY_OF_STATE[finding.state],
        findingIds: [finding.id],
      }));
    }
  }
  return { payloads, duplicates, payloadSha256: sha256Hex(JSON.stringify(payloads)) };
}
