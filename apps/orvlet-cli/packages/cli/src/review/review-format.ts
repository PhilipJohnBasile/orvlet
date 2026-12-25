// Output of `orvlet review` (specs/headless-cli.md): ranked findings with the verdict computed from
// their priorities, as text or one JSON object.
import {
  CHANGE_REVIEW_PRIORITIES,
  changeReviewFindingPriority,
  computeChangeReviewVerdict,
  formatChangeReviewVerdict,
  rankChangeReviewFindings,
  type ChangeReviewPriority,
  type ChangeReviewResult,
} from "@orvlet/shared/change-review";
import { ReviewSourceError, type ReviewDiff } from "./git-diff.js";

/** Some keyless local servers omit usage. Keep an absent count distinct from zero. */
export type ReviewOutput = Omit<ChangeReviewResult, "usage"> & { usage?: ChangeReviewResult["usage"] };

function formatSkipped(skipped: ReviewDiff["skipped"]): string | undefined {
  if (skipped.length === 0) return undefined;
  const noun = skipped.length === 1 ? "file was" : "files were";
  return `${skipped.length} ${noun} not reviewed: ${skipped.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`;
}

/** The repository review rules lines (specs/change-review.md, "Repository review rules"). */
function formatRules(rules: ChangeReviewResult["reviewRules"]): string[] {
  if (!rules) return [];
  if (rules.status === "untrusted") return ["Review rules: none (this folder is not trusted; run orvlet trust to use its AGENTS.md review rules)."];
  if (rules.status === "unavailable") return ["Review rules: none (the AGENTS.md files could not be read)."];
  if (rules.status === "none") return ["Review rules: none (no AGENTS.md file has a Review rules section)."];
  return [
    `Review rules applied (${rules.rules.length}):`,
    ...rules.rules.map((rule) => `    ${rule.id} ${rule.text} (${rule.source})`),
  ];
}

function lineRange(startLine: number, endLine: number): string {
  return endLine > startLine ? `${startLine}-${endLine}` : String(startLine);
}

export function formatReviewText(diff: ReviewDiff, result: ReviewOutput): string {
  const findings = rankChangeReviewFindings(result.findings);
  const lines = [`Review of ${diff.label}: ${formatChangeReviewVerdict(computeChangeReviewVerdict(findings))}`];
  for (const finding of findings) {
    const cited = finding.ruleIds?.length ? ` (rules ${finding.ruleIds.join(", ")})` : "";
    lines.push("", `[${changeReviewFindingPriority(finding)}] ${finding.path}:${lineRange(finding.startLine, finding.endLine)} ${finding.title}${cited}`);
    for (const bodyLine of finding.body.split("\n")) lines.push(bodyLine ? `    ${bodyLine}` : "");
  }
  if (result.summary) lines.push("", result.summary);
  const rules = formatRules(result.reviewRules);
  if (rules.length > 0) lines.push("", ...rules);
  if (result.droppedCount > 0) {
    lines.push("", `${result.droppedCount} finding(s) from the reviewer were not valid and were left out.`);
  }
  const skipped = formatSkipped(diff.skipped);
  if (skipped) lines.push("", skipped);
  lines.push(
    "",
    `Model ${result.model.providerId}/${result.model.modelId} · ${result.usage ? `${result.usage.totalTokens} tokens` : "token usage unavailable"} · ${result.requestCount} request(s)`,
  );
  return `${lines.join("\n")}\n`;
}

export function formatReviewJson(diff: ReviewDiff, result: ReviewOutput): string {
  const findings = rankChangeReviewFindings(result.findings).map((finding) => ({
    ...finding,
    priority: changeReviewFindingPriority(finding),
  }));
  const verdict = computeChangeReviewVerdict(findings);
  return `${JSON.stringify(
    {
      source: diff.label,
      verdict: { verdict: verdict.verdict, label: formatChangeReviewVerdict(verdict), counts: verdict.counts },
      findings,
      ...(result.summary ? { summary: result.summary } : {}),
      ...(result.reviewRules ? { reviewRules: result.reviewRules } : {}),
      skipped: diff.skipped,
      model: result.model,
      usage: result.usage,
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      requestCount: result.requestCount,
    },
    null,
    2,
  )}\n`;
}

export function formatNothingToReview(diff: ReviewDiff, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ source: diff.label, verdict: null, findings: [], skipped: diff.skipped }, null, 2)}\n`;
  }
  const skipped = formatSkipped(diff.skipped);
  return `No changes to review.${skipped ? `\n${skipped}` : ""}\n`;
}

/** The --fail-on threshold, or undefined when not given; throws on an unknown priority. */
export function parseReviewFailOn(value: string | undefined): ChangeReviewPriority | undefined {
  if (value === undefined) return undefined;
  const priority = value.trim().toUpperCase();
  if (!(CHANGE_REVIEW_PRIORITIES as readonly string[]).includes(priority)) {
    throw new ReviewSourceError(`--fail-on must be one of ${CHANGE_REVIEW_PRIORITIES.join(", ")}.`);
  }
  return priority as ChangeReviewPriority;
}

/** True when a finding has the threshold priority or a more urgent one. */
export function reviewReachesFailOn(
  findings: readonly Parameters<typeof changeReviewFindingPriority>[0][],
  failOn: ChangeReviewPriority | undefined,
): boolean {
  if (!failOn) return false;
  const limit = CHANGE_REVIEW_PRIORITIES.indexOf(failOn);
  return findings.some((finding) => CHANGE_REVIEW_PRIORITIES.indexOf(changeReviewFindingPriority(finding)) <= limit);
}
