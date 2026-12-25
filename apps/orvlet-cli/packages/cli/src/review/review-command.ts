// `orvlet review` (specs/headless-cli.md): collect one Git source, run the runtime's read-only
// reviewer (specs/change-review.md) and print the ranked findings. Git is read by the CLI itself;
// the reviewer can only read files through its allowlisted tools and never asks anything.
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { CHANGE_REVIEW_TIMEOUT_MS } from "@orvlet/shared/change-review";
import type { RunDependencies } from "../cli-types.js";
import { openHeadlessApp, type OpenedHeadlessApp } from "../headless-app.js";
import {
  checkRef,
  collectReviewDiff,
  parseRange,
  ReviewSourceError,
  type ReviewSource,
  type RunGit,
} from "./git-diff.js";
import { formatNothingToReview, formatReviewJson, formatReviewText } from "./review-format.js";
export {
  OFFLINE_DIFF_REVIEW_USAGE,
  formatOfflineDiffReviewText,
  isOfflineDiffReviewInvocation,
  planOfflineDiffReview,
  runOfflineDiffReviewCli,
} from "./offline-diff-review.js";

export interface ReviewCommandInput {
  positionals: readonly string[];
  uncommitted: boolean;
  staged: boolean;
  base?: string;
  commit?: string;
  model?: string;
  workingDirectory: string;
  runGit?: RunGit;
}

export function resolveReviewSource(input: ReviewCommandInput): ReviewSource {
  const chosen: ReviewSource[] = [];
  if (input.uncommitted) chosen.push({ kind: "uncommitted" });
  if (input.staged) chosen.push({ kind: "staged" });
  if (input.base !== undefined) chosen.push({ kind: "base", ref: checkRef(input.base) });
  if (input.commit !== undefined) chosen.push({ kind: "commit", ref: checkRef(input.commit) });
  if (input.positionals.length > 1) throw new ReviewSourceError("review takes at most one range.");
  if (input.positionals[0] !== undefined) {
    const range = parseRange(input.positionals[0]);
    if (!range) throw new ReviewSourceError(`Not a range: ${input.positionals[0]}. Use <from>..<to>.`);
    chosen.push(range);
  }
  if (chosen.length > 1) {
    throw new ReviewSourceError("Choose one of --uncommitted, --staged, --base, --commit or a range.");
  }
  return chosen[0] ?? { kind: "uncommitted" };
}

export async function runReviewCommand(
  ctx: RunContext,
  input: ReviewCommandInput,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  const json = options.json || options.outputFormat === "json";
  let opened: OpenedHeadlessApp | undefined;
  try {
    const source = resolveReviewSource(input);
    const diff = await collectReviewDiff({
      cwd: input.workingDirectory,
      source,
      ...(input.runGit ? { runGit: input.runGit } : {}),
    });
    if (diff.files.length === 0) {
      ctx.stdout.write(formatNothingToReview(diff, json));
      return 0;
    }
    opened = await openHeadlessApp({
      deps,
      options,
      version,
      workingDirectory: diff.root,
      ...(input.model ? { model: input.model } : {}),
    });
    const signal = AbortSignal.timeout(CHANGE_REVIEW_TIMEOUT_MS);
    const result = await opened.app.reviewChanges(
      { sourceLabel: diff.label, files: diff.files },
      {
        signal,
        onProgress: (progress) => {
          if (json) return;
          if (progress.phase === "reading" && progress.detail) ctx.stderr.write(`Reading ${progress.detail}\n`);
          else if (progress.phase === "reviewing") ctx.stderr.write("Reviewing…\n");
        },
      },
    );
    ctx.stdout.write(json ? formatReviewJson(diff, result) : formatReviewText(diff, result));
    return 0;
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const message = timedOut
      ? "The review took longer than 10 minutes and was stopped."
      : error instanceof Error
        ? error.message
        : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) ctx.stderr.write(`${error.stack}\n`);
    return 1;
  } finally {
    await opened?.close();
  }
}
