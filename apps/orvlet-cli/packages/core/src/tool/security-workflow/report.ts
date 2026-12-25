// Vulnerability write-ups (specs/security-workflows.md, "security_report"): findings grouped by root
// cause, one self-contained report per group with source excerpts, verified versus unverified
// claims and the proof files of the threat's reproduction.

import { basename, posix } from "node:path";
import type { SecurityFindingRecord, SecurityThreat, SecurityThreatModel } from "@orvlet/contracts";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { fileAtCommit } from "../security-validation/files.js";
import type { ToolExecutionContext } from "../types.js";
import { readWorkspaceText, slug } from "./common.js";

const TOOL = "security_report";
const EXCERPT_RADIUS = 3;
const MAX_POC_FILES = 20;
const MAX_POC_BYTES = 256 * 1024;

export interface ReportGroup {
  id: string;
  title: string;
  rootCause: string;
  findings: SecurityFindingRecord[];
  threat?: SecurityThreat;
}

const STATE_RANK: Record<SecurityFindingRecord["state"], number> = {
  repair_verified: 6,
  patch_reviewed: 5,
  patch_retested: 5,
  patch_proposed: 4,
  reproduced: 4,
  candidate: 2,
  not_reproduced: 1,
  dismissed: 0,
};

/** Findings grouped by root cause: the threat's sink when the model names one, else rule and folder. */
export function groupFindings(findings: readonly SecurityFindingRecord[], model: SecurityThreatModel | undefined): ReportGroup[] {
  const threats = new Map((model?.threats ?? []).map((threat) => [threat.id, threat]));
  const groups = new Map<string, ReportGroup>();
  for (const finding of findings) {
    const threat = threats.get(finding.threatId);
    const key = threat?.sink
      ? `threat:${threat.id}|${threat.sink.file}#${threat.sink.symbol}`
      : `rule:${finding.rule ?? finding.threatId}|${posix.dirname(finding.file)}`;
    let group = groups.get(key);
    if (!group) {
      group = threat?.sink
        ? { id: key, title: threat.title, rootCause: `${threat.title}: untrusted input reaches ${threat.sink.symbol} in ${threat.sink.file}.`, findings: [], threat }
        : {
            id: key,
            title: finding.title,
            rootCause: `The ${finding.rule ?? finding.threatId} pattern in ${posix.dirname(finding.file) === "." ? "the top-level folder" : posix.dirname(finding.file)}.`,
            findings: [],
            ...(threat ? { threat } : {}),
          };
      groups.set(key, group);
    }
    group.findings.push(finding);
  }
  const strongest = (group: ReportGroup) => Math.max(...group.findings.map((finding) => STATE_RANK[finding.state]));
  return [...groups.values()].sort((left, right) => strongest(right) - strongest(left) || left.title.localeCompare(right.title));
}

export interface ClaimLists {
  verified: string[];
  unverified: string[];
}

export function claimsOf(finding: SecurityFindingRecord): ClaimLists {
  const verified: string[] = [];
  const unverified: string[] = [];
  const where = `${finding.file}:${finding.line}`;
  for (const record of finding.validations) {
    if (record.error) continue;
    const at = record.revision.slice(0, 12);
    if (record.kind === "reproduce" && record.reproduced && record.revision === finding.revision) {
      verified.push(`${where}: reproduced at ${at} by \`${record.command.join(" ")}\` (${record.sandbox}).`);
    } else if (record.kind === "patch_retest" && record.patchApplied && !record.reproduced && record.regression?.passed !== false) {
      verified.push(`${where}: the proposed patch applied in a fresh copy, the reproduction no longer occurred and the regression command passed.`);
    } else if (record.kind === "repair_verify" && !record.reproduced && record.revision !== finding.revision && record.regression?.passed !== false) {
      verified.push(`${where}: repair verified at ${at}${record.reviewedPatchPresent ? " (the reviewed patch is present)" : ""}.`);
    } else if (record.kind === "reproduce" && !record.reproduced) {
      unverified.push(`${where}: reproduction at ${at} did not reproduce (oracle not met).`);
    }
  }
  for (const review of finding.reviews) {
    const note = review.note ? ` Note: ${review.note}` : "";
    if (review.decision === "dismiss") unverified.push(`${where}: dismissed by the user.${note}`);
    else verified.push(`${where}: the user recorded "${review.decision}" at ${review.at}.${note}`);
  }
  if (finding.reachability) {
    const reach = finding.reachability;
    unverified.push(`${where}: static reachability is ${reach.status}${reach.reason ? ` (${reach.reason})` : ""}; a trace is not a reproduction.`);
  }
  if (finding.validations.every((record) => record.kind !== "reproduce" || !record.reproduced)) {
    unverified.push(`${where}: ${finding.state === "candidate" ? "a candidate recorded by" : `state ${finding.state}, recorded by`} origin "${finding.origin}"; no recorded reproduction.`);
  }
  if (finding.unverified) unverified.push(`${where}: the ledger entry was not trusted (${finding.unverified.reason}).`);
  return { verified, unverified };
}

function fenced(text: string, language = ""): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** Numbered lines around a finding, read at its revision (else from the workspace). */
export async function excerptOf(context: ToolExecutionContext, finding: SecurityFindingRecord): Promise<{ text: string; source: string }> {
  let content: string | undefined;
  let source = `revision ${finding.revision.slice(0, 12)}`;
  const atCommit = await fileAtCommit(context, TOOL, finding.revision, finding.file).catch(() => ({ error: "unavailable" }) as { error: string });
  if (!("error" in atCommit)) content = atCommit.content;
  else {
    const read = await readWorkspaceText(context, finding.file);
    if (read.status === "ok") {
      content = read.text;
      source = "the working tree (the file at the finding's revision could not be read)";
    }
  }
  if (content === undefined) return { text: "(source not available)", source: "not available" };
  const lines = content.split(/\r?\n/u);
  const from = Math.max(1, finding.line - EXCERPT_RADIUS);
  const to = Math.min(lines.length, finding.line + EXCERPT_RADIUS);
  const width = String(to).length;
  const numbered = [];
  for (let number = from; number <= to; number += 1) {
    numbered.push(`${number === finding.line ? ">" : " "} ${String(number).padStart(width)} | ${redactSecretText(lines[number - 1] ?? "").slice(0, 300)}`);
  }
  return { text: numbered.join("\n"), source };
}

/** Relative files named by the threat's reproduction command that exist in the workspace. */
export async function proofFiles(context: ToolExecutionContext, threat: SecurityThreat | undefined): Promise<{ path: string; content: string }[]> {
  if (!threat) return [];
  const candidates = [...new Set(threat.reproduction.command.slice(1).filter((arg) => !arg.startsWith("-") && !arg.startsWith("/") && !arg.split("/").includes("..") && /[./]/u.test(arg)))];
  const files: { path: string; content: string }[] = [];
  for (const candidate of candidates.slice(0, MAX_POC_FILES)) {
    const read = await readWorkspaceText(context, candidate, MAX_POC_BYTES);
    if (read.status === "ok") files.push({ path: read.shown, content: read.text });
  }
  return files;
}

const SEVERITY_BY_STATE = (group: ReportGroup): string => {
  const best = Math.max(...group.findings.map((finding) => STATE_RANK[finding.state]));
  if (best >= 4) return "High confidence: at least one finding was reproduced.";
  if (best >= 2) return "Unconfirmed: findings are candidates; treat as leads.";
  return "Low confidence: not reproduced or dismissed.";
};

export async function buildReport(
  context: ToolExecutionContext,
  group: ReportGroup,
  poc: readonly { path: string; content: string }[],
): Promise<{ markdown: string; verified: number; unverified: number }> {
  const lines: string[] = [`# ${redactSecretText(group.title)}`, "", `**Root cause.** ${redactSecretText(group.rootCause)}`, "", `**Confidence.** ${SEVERITY_BY_STATE(group)}`, ""];
  if (group.threat) {
    lines.push(`**Threat model.** ${group.threat.id}${group.threat.category ? ` (${group.threat.category})` : ""}; entry point ${group.threat.entryPoint}.`, "");
    if (group.threat.description) lines.push(redactSecretText(group.threat.description), "");
  }
  lines.push("## Affected locations", "");
  for (const finding of group.findings) lines.push(`- \`${finding.file}:${finding.line}\` - ${redactSecretText(finding.title)} (${finding.id}, ${finding.state}, revision ${finding.revision.slice(0, 12)})`);
  lines.push("", "## Source excerpts", "");
  for (const finding of group.findings) {
    const excerpt = await excerptOf(context, finding);
    lines.push(`### ${finding.file}:${finding.line}`, "", `From ${excerpt.source}.`, "", fenced(excerpt.text), "");
  }
  const verified: string[] = [];
  const unverified: string[] = [];
  for (const finding of group.findings) {
    const claims = claimsOf(finding);
    verified.push(...claims.verified);
    unverified.push(...claims.unverified);
  }
  lines.push("## Verified claims", "", ...(verified.length > 0 ? verified.map((claim) => `- ${redactSecretText(claim)}`) : ["- None. Nothing in this group was reproduced or reviewed by the user."]), "");
  lines.push("## Unverified claims", "", ...(unverified.length > 0 ? unverified.map((claim) => `- ${redactSecretText(claim)}`) : ["- None."]), "");
  lines.push("## Reproduction", "");
  if (group.threat) {
    lines.push(`Command (runs in an isolated copy, no network): \`${group.threat.reproduction.command.join(" ")}\``, `Reproduced when: exit code ${group.threat.reproduction.reproducedWhen.exitCode ?? 0} and the output includes \`${redactSecretText(group.threat.reproduction.reproducedWhen.outputIncludes)}\`.`, "");
  } else lines.push("No threat model entry names a reproduction for this group.", "");
  lines.push("## Proof of concept", "", poc.length > 0 ? `Files are in \`poc/\` next to this report: ${poc.map((file) => `\`${file.path}\``).join(", ")}.` : "No proof files exist for this group, so there is no `poc/` folder.", "");
  lines.push("---", "Generated locally by Orvlet from the findings ledger. Claims under Unverified are leads, not proof.", "");
  return { markdown: `${lines.join("\n")}`, verified: verified.length, unverified: unverified.length };
}

export function reportFolder(outDir: string, index: number, group: ReportGroup): string {
  return posix.join(outDir.replace(/\/+$/u, ""), `${String(index + 1).padStart(2, "0")}-${slug(group.title, "finding")}`);
}

export function pocTarget(folder: string, filePath: string): string {
  const safe = filePath.split("/").filter((part) => part && part !== "." && part !== "..").join("/") || basename(filePath);
  return posix.join(folder, "poc", safe);
}
