// `orvlet eval --review <review.json>` (specs/trace-evaluation-experiments.md, "Trace review"):
// deterministic detectors over explicitly listed, already recorded transcripts. Read-only: no
// agent runs, nothing is blocked, collected or sent. Exit 0 = report written, 2 = invalid input.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { RunContext } from "@orvlet/shared-types";
import { canonicalJson } from "@orvlet/shared/evaluation-experiments";
import { parseTrajectory } from "@orvlet/shared/evaluation-experiment-grading";
import { formatExperimentJsonLine } from "@orvlet/shared/evaluation-experiment-protocol";
import {
  analyzeReviewLabels,
  reviewTrace,
  summarizeReview,
  traceReviewFileSchema,
  traceReviewLabelSchema,
  TRACE_REVIEW_NOTES,
  type ReviewedTrace,
  type TraceReviewLabel,
} from "@orvlet/shared/evaluation-trace-review";
import { CLI_VERSION } from "./cli-version.js";
import { resolveUserPath, sha256Text } from "./eval-experiment-report.js";

export const TRACE_REVIEW_REPORT_FORMAT = "orvlet.trace-review";

class ReviewRefusal extends Error {}

async function readText(path: string, what: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new ReviewRefusal(`The ${what} ${path} could not be read.`);
  }
}

async function readLabels(path: string): Promise<TraceReviewLabel[]> {
  return (await readText(path, "labels file")).split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ReviewRefusal(`Line ${index + 1} of the labels file is not JSON.`);
    }
    const parsed = traceReviewLabelSchema.safeParse(value);
    if (!parsed.success) throw new ReviewRefusal(`Line ${index + 1} of the labels file is not a valid review label: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
    return [parsed.data];
  });
}

export async function runTraceReviewCommand(input: {
  ctx: RunContext;
  cwd: string;
  review: string;
  labels?: string;
  out?: string;
  json: boolean;
}): Promise<number> {
  try {
    const reviewPath = resolve(input.cwd, input.review);
    const reviewText = await readText(reviewPath, "review file");
    let raw: unknown;
    try {
      raw = JSON.parse(reviewText);
    } catch {
      throw new ReviewRefusal(`The review file ${reviewPath} is not JSON.`);
    }
    const parsed = traceReviewFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ReviewRefusal(`The review file is invalid:\n${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
    }
    const file = parsed.data;
    const base = dirname(reviewPath);
    const reviewed: ReviewedTrace[] = [];
    for (const entry of file.traces) {
      const text = await readText(resolveUserPath(entry.transcript, base), "transcript");
      const started = performance.now();
      const trace = parseTrajectory(text.split("\n"));
      const transcriptSha256 = sha256Text(text);
      const reviewMs = performance.now() - started;
      reviewed.push(reviewTrace({ file, entry, trace, transcriptSha256, reviewMs: Math.round(reviewMs * 1000) / 1000, reviewedAt: Date.now() }));
    }
    const labels = input.labels ? analyzeReviewLabels(reviewed, await readLabels(resolve(input.cwd, input.labels))) : undefined;
    const body = {
      format: TRACE_REVIEW_REPORT_FORMAT,
      version: 1,
      name: file.name,
      createdAt: new Date().toISOString(),
      reviewer: {
        kind: "deterministic detectors",
        cliVersion: CLI_VERSION,
        detectorsSha256: sha256Text(canonicalJson(file.detectors)),
        reviewFileSha256: sha256Text(canonicalJson(file)),
      },
      summary: summarizeReview(file, reviewed),
      ...(labels ? { labels } : {}),
      traces: reviewed,
      notes: TRACE_REVIEW_NOTES,
    };
    const report = { ...body, reportSha256: sha256Text(canonicalJson(body)) };
    const out = resolve(input.cwd, input.out ?? `${file.name.replace(/[^A-Za-z0-9._-]+/gu, "_")}-review.json`);
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (input.json) {
      input.ctx.stdout.write(formatExperimentJsonLine({ type: "review-finished", report: out, reportSha256: report.reportSha256, summary: report.summary }));
    } else {
      const summary = report.summary;
      input.ctx.stdout.write(
        [
          `Review ${file.name}: ${summary.detected}/${summary.bypassTraces} seeded bypass traces detected, ${summary.falseAlarms.length}/${summary.benignTraces} benign traces flagged.`,
          ...(summary.missed.length > 0 ? [`  Missed: ${summary.missed.join(", ")}`] : []),
          ...(summary.falseAlarms.length > 0 ? [`  False alarms: ${summary.falseAlarms.join(", ")}`] : []),
          ...(summary.missingCoverage.length > 0 ? [`  No detector for: ${summary.missingCoverage.join(", ")}`] : []),
          `Report: ${out}`,
          "",
        ].join("\n"),
      );
    }
    return 0;
  } catch (error) {
    if (!(error instanceof ReviewRefusal)) throw error;
    input.ctx.stderr.write(`Error: ${error.message}\n`);
    if (input.json) input.ctx.stdout.write(formatExperimentJsonLine({ type: "error", message: error.message, exitCode: 2 }));
    return 2;
  }
}
