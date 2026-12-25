// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet review --staged` / `--branch <ref>` offline pre-commit & branch diff review (#3411,
// specs/council-r2-wave-b1-cli-wiring.md). Pure CPU, zero network calls, zero model runtime,
// and automatic secret redaction in both text and `--json` reports.
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  parseUnifiedGitDiff,
  runOfflineDiffReview,
  type OfflineReviewFinding,
  type OfflineReviewMode,
  type OfflineReviewReport,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import {
  GIT_EMPTY_TREE,
  ReviewSourceError,
  checkRef,
  runGitCommand,
  stagedReviewGit,
  type RunGit,
} from "./git-diff.js";
import { isOfflineDiffReviewInvocation } from "../mcp-serve/invocation.js";

export { isOfflineDiffReviewInvocation, parseUnifiedGitDiff, runOfflineDiffReview };
export const planOfflineDiffReview = runOfflineDiffReview;
export type { OfflineReviewFinding, OfflineReviewMode, OfflineReviewReport };

const MAX_DIFF_FILE_BYTES = 64 * 1024 * 1024;
const OFFLINE_DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

export const OFFLINE_DIFF_REVIEW_USAGE = `Usage:
  orvlet review --staged [--offline] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]
  orvlet review --branch <ref> [--offline] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]
  orvlet review --offline [--staged | --branch <ref>] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]

For an optional pre-commit check, see orvlet review hook --help.
Pure-CPU offline diff review hook (#3411): inspects unified Git diffs for leaked secrets (masked as
[REDACTED_SECRET]), merge conflict markers, debug statements, TODO/FIXME markers, and oversized hunks
with zero network calls and zero model runtime.
Exit codes: 0 passed, 1 warning gate failed (--fail-on-warnings) or invalid input/Git error, 2 blocking error finding.
`;

export interface OfflineDiffReviewCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
  readonly runGit?: RunGit;
}

function parsePositiveInt(raw: string | undefined, flag: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${flag} must be a whole number between 1 and ${max}.`);
  }
  return parsed;
}

async function readDiffFile(filePath: string): Promise<string> {
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error(`Diff file ${JSON.stringify(filePath)} is not a regular file.`);
  if (info.size > MAX_DIFF_FILE_BYTES) {
    throw new Error(`Diff file ${JSON.stringify(filePath)} exceeds 64 MiB.`);
  }
  return readFile(filePath, "utf8");
}

async function collectUnifiedDiffFromGit(
  cwd: string,
  mode: OfflineReviewMode,
  targetRef: string | undefined,
  runGit: RunGit,
): Promise<string> {
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], cwd);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new ReviewSourceError(`Not a Git working tree: ${cwd}`);
  }
  const rootRes = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (rootRes.code !== 0 || !rootRes.stdout.trim()) {
    throw new ReviewSourceError("git rev-parse --show-toplevel failed.");
  }
  const root = rootRes.stdout.trim();
  const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], root)).code === 0;
  if (mode === "branch") {
    if (!hasHead) {
      throw new ReviewSourceError("This repository has no commits yet; use --staged instead.");
    }
    const ref = checkRef(targetRef ?? "HEAD");
    const res = await runGit(["diff", ...OFFLINE_DIFF_FLAGS, `${ref}...HEAD`], root);
    if (res.code !== 0) throw new ReviewSourceError(`git diff ${ref}...HEAD failed (exit code ${res.code}).`);
    return res.stdout;
  }
  const head = hasHead ? "HEAD" : GIT_EMPTY_TREE;
  const stagedGit = await stagedReviewGit(cwd, runGit);
  const res = await stagedGit(["diff", "--cached", ...OFFLINE_DIFF_FLAGS, head], root);
  if (res.code !== 0) throw new ReviewSourceError(`git diff --cached failed (exit code ${res.code}).`);
  return res.stdout;
}

export function formatOfflineDiffReviewText(report: OfflineReviewReport): string {
  const lines = [
    `${report.summary}`,
    `Command: ${report.commandPreview} · Hunks: ${report.hunksReviewed}${report.truncatedHunks > 0 ? ` (${report.truncatedHunks} truncated)` : ""}`,
  ];
  if (report.binaryFiles.length > 0) {
    lines.push(`Binary files skipped (${report.binaryFiles.length}): ${report.binaryFiles.join(", ")}`);
  }
  for (const finding of report.findings) {
    const tag = finding.severity.toUpperCase();
    lines.push(
      "",
      `[${tag}] ${finding.filePath}:${finding.lineNumber} (${finding.rule}) ${finding.message}`,
      `    ${finding.excerpt}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function writeJsonError(stdout: NodeJS.WritableStream, message: string): void {
  stdout.write(
    `${JSON.stringify(
      {
        object: "orvlet.offlineDiffReview",
        status: "error",
        exitCode: 1,
        passed: false,
        error: message,
      },
      null,
      2,
    )}\n`,
  );
}

function stripLeadingCommandTokens(argv: readonly string[]): string[] {
  const out: string[] = [];
  let strippedReview = false;
  let strippedOfflineSub = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!strippedReview && tok === "review") {
      strippedReview = true;
      continue;
    }
    if (strippedReview && !strippedOfflineSub && tok === "offline" && out.every((t) => t.startsWith("-"))) {
      strippedOfflineSub = true;
      continue;
    }
    out.push(tok);
  }
  return out;
}

function parseOfflineReviewArgs(rawArgs: string[]) {
  return parseArgs({
    args: rawArgs,
    options: {
      staged: { type: "boolean" },
      branch: { type: "string" },
      "diff-file": { type: "string" },
      offline: { type: "boolean" },
      "fail-on-warnings": { type: "boolean" },
      "max-hunks": { type: "string" },
      "max-lines-per-hunk": { type: "string" },
      cwd: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  });
}

export async function runOfflineDiffReviewCli(
  context: OfflineDiffReviewCommandContext,
): Promise<number> {
  const rawArgs = stripLeadingCommandTokens(context.argv);
  const wantsJson = rawArgs.includes("--json");

  let parsed: ReturnType<typeof parseOfflineReviewArgs>;
  try {
    parsed = parseOfflineReviewArgs(rawArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) writeJsonError(context.stdout, message);
    context.stderr.write(`${message}\n\n${OFFLINE_DIFF_REVIEW_USAGE}`);
    return 1;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    context.stdout.write(OFFLINE_DIFF_REVIEW_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    const message = `Unexpected positional argument "${positionals[0]}".`;
    if (values.json) writeJsonError(context.stdout, message);
    context.stderr.write(`${message}\n\n${OFFLINE_DIFF_REVIEW_USAGE}`);
    return 1;
  }
  if (values.staged && values.branch !== undefined) {
    const message = "Choose either --staged or --branch <ref>, not both.";
    if (values.json) writeJsonError(context.stdout, message);
    context.stderr.write(`${message}\n\n${OFFLINE_DIFF_REVIEW_USAGE}`);
    return 1;
  }
  if (values.branch !== undefined && !values.branch.trim()) {
    const message = "--branch requires a non-empty Git ref.";
    if (values.json) writeJsonError(context.stdout, message);
    context.stderr.write(`${message}\n\n${OFFLINE_DIFF_REVIEW_USAGE}`);
    return 1;
  }

  const baseDir = resolve(context.cwd, values.cwd ?? ".");
  try {
    const maxHunks = parsePositiveInt(values["max-hunks"], "--max-hunks", 5_000);
    const maxLinesPerHunk = parsePositiveInt(values["max-lines-per-hunk"], "--max-lines-per-hunk", 20_000);
    const mode: OfflineReviewMode = values.branch !== undefined ? "branch" : "staged";
    const targetRef = values.branch !== undefined ? checkRef(values.branch.trim()) : undefined;
    const diffText = values["diff-file"]
      ? await readDiffFile(resolve(baseDir, values["diff-file"].trim()))
      : await collectUnifiedDiffFromGit(baseDir, mode, targetRef, context.runGit ?? runGitCommand);

    const report = runOfflineDiffReview({
      mode,
      ...(targetRef ? { targetRef } : {}),
      diffText,
      ...(maxHunks !== undefined ? { maxHunks } : {}),
      ...(maxLinesPerHunk !== undefined ? { maxLinesPerHunk } : {}),
      ...(values["fail-on-warnings"] ? { failOnWarnings: true } : {}),
    });

    if (values.json) {
      context.stdout.write(`${JSON.stringify({ object: "orvlet.offlineDiffReview", ...report }, null, 2)}\n`);
    } else {
      context.stdout.write(formatOfflineDiffReviewText(report));
    }
    return report.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (values.json) writeJsonError(context.stdout, message);
    context.stderr.write(`orvlet review: ${message}\n`);
    return 1;
  }
}
