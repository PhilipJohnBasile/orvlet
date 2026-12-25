// `orvlet security scan` (specs/security-gate.md; ledger row 1666): the security_scan rules over one
// Git source, optionally a baseline and a local model security review with time and cost caps, then
// text, JSON or SARIF output and an exit code from the chosen severity threshold.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ChangeReviewCostCapError,
  SECURITY_GATE_EXIT,
  SECURITY_REVIEW_RULE_PREFIX,
  blockingSecurityFindings,
  compareSecurityFindingsToBaseline,
  parseSecurityGateThreshold,
  scanSecurityGateFiles,
  securityGateCounts,
  securityGateSarif,
  sortSecurityFindings,
  type SecurityGateThreshold,
} from "@orvlet/core";
import { SecurityBaselineFileSchema, type SecurityScanFinding } from "@orvlet/contracts";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { openHeadlessApp } from "../headless-app.js";
import { collectReviewDiff, ReviewSourceError, type RunGit } from "../review/git-diff.js";
import { collectSecurityFiles, parseSecuritySource, type SecuritySource } from "./security-sources.js";

export const SECURITY_REVIEW_DEFAULT_SECONDS = 300;

export interface SecurityScanArgs {
  source: SecuritySource;
  format: "text" | "json" | "sarif";
  output?: string;
  failOn: SecurityGateThreshold;
  baseline?: string;
  review: boolean;
  reviewOptional: boolean;
  model?: string;
  maxSeconds: number;
  maxCostUsd?: number;
}

export function parseSecurityScanArgs(argv: readonly string[]): SecurityScanArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      staged: { type: "boolean" },
      uncommitted: { type: "boolean" },
      tree: { type: "boolean" },
      base: { type: "string" },
      range: { type: "string" },
      format: { type: "string" },
      json: { type: "boolean" },
      output: { type: "string", short: "o" },
      "fail-on": { type: "string" },
      baseline: { type: "string" },
      review: { type: "boolean" },
      "review-optional": { type: "boolean" },
      model: { type: "string" },
      "max-seconds": { type: "string" },
      "max-cost": { type: "string" },
    },
  });
  if (positionals.length > 0) throw new ReviewSourceError(`Unexpected argument: ${positionals[0]}`);
  const format = values.json ? "json" : (values.format ?? "text");
  if (format !== "text" && format !== "json" && format !== "sarif") throw new ReviewSourceError("--format must be text, json or sarif.");
  const failOn = parseSecurityGateThreshold(values["fail-on"] ?? "high");
  if (!failOn) throw new ReviewSourceError("--fail-on must be high, medium, low or none.");
  const maxSeconds = values["max-seconds"] === undefined ? SECURITY_REVIEW_DEFAULT_SECONDS : Number(values["max-seconds"]);
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 3_600) throw new ReviewSourceError("--max-seconds must be a whole number from 1 to 3600.");
  const maxCostUsd = values["max-cost"] === undefined ? undefined : Number(values["max-cost"]);
  if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) throw new ReviewSourceError("--max-cost must be a positive number of US dollars.");
  if ((values.model || values["max-cost"] || values["review-optional"]) && !values.review) {
    throw new ReviewSourceError("--model, --max-cost and --review-optional need --review.");
  }
  const source = parseSecuritySource(values);
  if (values.review && source.kind === "tree") throw new ReviewSourceError("--review needs a set of changes: use --staged, --uncommitted, --base or --range.");
  return {
    source,
    format,
    ...(values.output ? { output: values.output } : {}),
    failOn,
    ...(values.baseline ? { baseline: values.baseline } : {}),
    review: values.review === true,
    reviewOptional: values["review-optional"] === true,
    ...(values.model ? { model: values.model } : {}),
    maxSeconds,
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
  };
}

interface BaselineOutcome {
  findings: SecurityScanFinding[];
  summary?: { path: string; status: "compared" | "missing" | "invalid"; known: number; dismissed: number; resolved: number };
}

async function applyBaseline(root: string, path: string, findings: SecurityScanFinding[]): Promise<BaselineOutcome> {
  const absolute = isAbsolute(path) ? path : resolve(root, path);
  let text: string;
  try {
    text = await readFile(absolute, "utf8");
  } catch {
    return { findings, summary: { path, status: "missing", known: 0, dismissed: 0, resolved: 0 } };
  }
  let parsed;
  try {
    parsed = SecurityBaselineFileSchema.safeParse(JSON.parse(text));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) return { findings, summary: { path, status: "invalid", known: 0, dismissed: 0, resolved: 0 } };
  const compared = compareSecurityFindingsToBaseline(findings, parsed.data);
  return { findings: compared.newFindings, summary: { path, status: "compared", known: compared.known, dismissed: compared.dismissed, resolved: compared.resolved } };
}

export interface SecurityReviewOutcome {
  status: "done" | "failed" | "timeout" | "cost-cap";
  findings: SecurityScanFinding[];
  model?: string;
  costUsd?: number;
  totalTokens?: number;
  message?: string;
}

function reviewFingerprint(path: string, title: string): string {
  return `${createHash("sha256").update(`${SECURITY_REVIEW_RULE_PREFIX}security\0${path}\0${title}`).digest("hex").slice(0, 16)}:0`;
}

async function runSecurityReview(cwd: string, args: SecurityScanArgs, deps: RunDependencies, version: string, runGit?: RunGit): Promise<SecurityReviewOutcome> {
  const reviewSource = args.source.kind === "tree" ? { kind: "uncommitted" as const } : args.source;
  const diff = await collectReviewDiff({ cwd, source: reviewSource, ...(runGit ? { runGit } : {}) });
  if (diff.files.length === 0) return { status: "done", findings: [] };
  const opened = await openHeadlessApp({
    deps,
    options: { force: false, json: false, noColor: true, verbose: false },
    version,
    workingDirectory: diff.root,
    ...(args.model ? { model: args.model } : {}),
  });
  const timeout = AbortSignal.timeout(args.maxSeconds * 1_000);
  try {
    const result = await opened.app.reviewChanges(
      { sourceLabel: diff.label, files: diff.files, focus: "security" },
      { signal: timeout, ...(args.maxCostUsd === undefined ? {} : { maxCostUsd: args.maxCostUsd }) },
    );
    return {
      status: "done",
      model: `${result.model.providerId}/${result.model.modelId}`,
      totalTokens: result.usage.totalTokens,
      ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
      findings: result.findings.map((finding) => ({
        file: finding.path,
        line: finding.startLine,
        severity: finding.severity,
        rule: `${SECURITY_REVIEW_RULE_PREFIX}security`,
        message: finding.title,
        snippet: finding.body.replace(/\s+/gu, " ").slice(0, 200),
        fingerprint: reviewFingerprint(finding.path, finding.title),
      })),
    };
  } catch (error) {
    if (error instanceof ChangeReviewCostCapError) return { status: "cost-cap", findings: [], message: error.message };
    if (timeout.aborted) return { status: "timeout", findings: [], message: `The security review took longer than ${args.maxSeconds} s and was stopped.` };
    return { status: "failed", findings: [], message: error instanceof Error ? error.message : String(error) };
  } finally {
    await opened.close();
  }
}

export interface SecurityScanReport {
  source: string;
  failOn: SecurityGateThreshold;
  findings: SecurityScanFinding[];
  blocking: number;
  counts: Record<"high" | "medium" | "low", number>;
  filesScanned: number;
  skipped: Array<{ path: string; reason: string }>;
  truncated: boolean;
  baseline?: BaselineOutcome["summary"];
  review?: Omit<SecurityReviewOutcome, "findings"> & { findingCount: number };
  exitCode: number;
}

export async function runSecurityScan(input: {
  cwd: string;
  args: SecurityScanArgs;
  deps: RunDependencies;
  version: string;
  runGit?: RunGit;
}): Promise<SecurityScanReport> {
  const { args } = input;
  const collected = await collectSecurityFiles({ cwd: input.cwd, source: args.source, ...(input.runGit ? { runGit: input.runGit } : {}) });
  let findings = scanSecurityGateFiles(collected.files, { reportSensitiveFiles: collected.changes });
  let baseline: BaselineOutcome["summary"];
  if (args.baseline) {
    const outcome = await applyBaseline(collected.root, args.baseline, findings);
    findings = outcome.findings;
    baseline = outcome.summary;
  }
  let review: SecurityScanReport["review"];
  let reviewError = false;
  if (args.review) {
    const outcome = await runSecurityReview(input.cwd, args, input.deps, input.version, input.runGit);
    const { findings: reviewFindings, ...rest } = outcome;
    review = { ...rest, findingCount: reviewFindings.length };
    findings = sortSecurityFindings([...findings, ...reviewFindings]);
    reviewError = outcome.status !== "done" && !args.reviewOptional;
  }
  const blocking = blockingSecurityFindings(findings, args.failOn).length;
  return {
    source: collected.label,
    failOn: args.failOn,
    findings,
    blocking,
    counts: securityGateCounts(findings),
    filesScanned: collected.files.filter((file) => file.content !== undefined).length,
    skipped: collected.skipped,
    truncated: collected.truncated,
    ...(baseline ? { baseline } : {}),
    ...(review ? { review } : {}),
    exitCode: reviewError ? SECURITY_GATE_EXIT.error : blocking > 0 ? SECURITY_GATE_EXIT.findings : SECURITY_GATE_EXIT.pass,
  };
}

export function formatSecurityScanText(report: SecurityScanReport): string {
  const lines: string[] = [];
  const { high, medium, low } = report.counts;
  lines.push(
    report.findings.length === 0
      ? `Security scan of ${report.source}: no findings in ${report.filesScanned} file(s).`
      : `Security scan of ${report.source}: ${report.findings.length} finding(s) — ${high} high, ${medium} medium, ${low} low.`,
  );
  for (const finding of report.findings) {
    lines.push(`${finding.file}:${finding.line} [${finding.severity}] ${finding.rule} — ${finding.message}`, `    ${finding.snippet}`);
  }
  if (report.baseline) {
    const b = report.baseline;
    lines.push(
      b.status === "compared"
        ? `Baseline ${b.path}: ${b.known} known and ${b.dismissed} dismissed finding(s) not listed; ${b.resolved} no longer found.`
        : b.status === "missing"
          ? `Baseline ${b.path} does not exist; every finding is new.`
          : `Baseline ${b.path} is not a valid baseline; every finding is new.`,
    );
  }
  if (report.review) {
    const r = report.review;
    const cost = r.costUsd === undefined ? "not priced" : `$${r.costUsd.toFixed(4)}`;
    lines.push(
      r.status === "done"
        ? `Model security review${r.model ? ` (${r.model})` : ""}: ${r.findingCount} finding(s), ${r.totalTokens ?? 0} tokens, cost ${cost}.`
        : `Model security review ${r.status === "timeout" ? "timed out" : r.status === "cost-cap" ? "stopped at the cost cap" : "failed"}: ${r.message ?? ""}`,
    );
  }
  if (report.skipped.length > 0) lines.push(`Not scanned: ${report.skipped.slice(0, 5).map((entry) => `${entry.path} (${entry.reason})`).join(", ")}${report.skipped.length > 5 ? ", …" : ""}`);
  if (report.truncated) lines.push("Only the first 5000 files were scanned.");
  lines.push(formatSecurityResultLine(report), "Findings are heuristic leads to review, not proof; no finding does not mean the code is safe.");
  return `${lines.join("\n")}\n`;
}

export function formatSecurityResultLine(report: Pick<SecurityScanReport, "exitCode" | "failOn" | "blocking">): string {
  if (report.exitCode === SECURITY_GATE_EXIT.error) {
    return "Result: error (the model security review did not finish; pass --review-optional to gate on the rules alone).";
  }
  if (report.failOn === "none") return "Result: pass (--fail-on none).";
  return report.blocking > 0
    ? `Result: blocked — ${report.blocking} finding(s) at ${report.failOn} or above.`
    : `Result: pass — nothing at ${report.failOn} or above.`;
}

export function formatSecurityScanJson(report: SecurityScanReport): string {
  return `${JSON.stringify({ version: 1, ...report }, null, 2)}\n`;
}

export async function runSecurityScanCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies, version: string, cwd: string): Promise<number> {
  let args: SecurityScanArgs;
  try {
    args = parseSecurityScanArgs(argv);
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return SECURITY_GATE_EXIT.error;
  }
  try {
    const report = await runSecurityScan({ cwd, args, deps, version });
    const body =
      args.format === "sarif"
        ? `${JSON.stringify(securityGateSarif({ findings: report.findings, toolVersion: version, source: report.source }), null, 2)}\n`
        : args.format === "json"
          ? formatSecurityScanJson(report)
          : formatSecurityScanText(report);
    if (args.output) {
      const target = isAbsolute(args.output) ? args.output : resolve(cwd, args.output);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, body);
      ctx.stderr.write(formatSecurityScanText(report));
    } else {
      ctx.stdout.write(body);
      if (args.format !== "text") ctx.stderr.write(`${formatSecurityResultLine(report)}\n`);
    }
    return report.exitCode;
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return SECURITY_GATE_EXIT.error;
  }
}
