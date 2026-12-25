// Runtime side of Simplify changes (specs/simplify-changes.md; ledger row 1655): the read-only
// reviewer loop with the cleanup prompt, on the review model or the user's chosen models (2–3
// parallel reviewers). Every proposed edit is validated before it is returned: its file must be one
// of the request's changed files, resolve inside the workspace (symbolic links followed), and contain
// the search text exactly once. Nothing here writes a file; the renderer applies accepted edits.

import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { ModelSelection } from "@orvlet/contracts";
import {
  CHANGE_SIMPLIFY_MAX_EDITS,
  CHANGE_SIMPLIFY_MAX_PATCH_LENGTH,
  applyChangeSimplifyEdit,
  normalizeChangeReviewPath,
  parseChangeSimplifyAnswer,
  type ChangeReviewResult,
  type ChangeSimplifyEdit,
  type ChangeSimplifyProposal,
} from "@orvlet/shared/change-review";
import type { AgentRuntimeInternal } from "./internal.js";
import { buildChangeSimplifyMessages, checkProjectPathContainment } from "../review/change-review-loop.js";
import {
  modelOf,
  resolveReviewModel,
  resolveReviewerModels,
  runReviewerLoop,
  type ChangeReviewOptions,
  type ReviewerLoopOutcome,
} from "./change-reviewer-loop.js";
import type { ChangeReviewRequest } from "./change-review.js";

const SIMPLIFY_FILE_MAX_BYTES = 1024 * 1024;

export type SimplifyDropReason = "outside-changes" | "outside-project" | "unreadable" | "not-found" | "ambiguous" | "unchanged" | "too-large";

export interface ValidatedSimplifyEdits {
  edits: ChangeSimplifyEdit[];
  dropped: Array<{ path: string; reason: SimplifyDropReason }>;
}

/**
 * Validates proposals against the changed files (pure apart from the injected reads): the path must
 * name one of `changedPaths`, the read must succeed, and the search text must occur exactly once.
 */
export async function validateSimplifyProposals(input: {
  proposals: readonly ChangeSimplifyProposal[];
  changedPaths: readonly string[];
  /** The file's current text, or undefined when it is outside the project or cannot be read. */
  readFile: (path: string) => Promise<{ text: string } | { error: "outside-project" | "unreadable" }>;
  idPrefix: string;
}): Promise<ValidatedSimplifyEdits> {
  const changed = new Map(input.changedPaths.map((path) => [normalizeChangeReviewPath(path), path]));
  const texts = new Map<string, { text: string } | { error: "outside-project" | "unreadable" }>();
  const edits: ChangeSimplifyEdit[] = [];
  const dropped: ValidatedSimplifyEdits["dropped"] = [];
  for (const proposal of input.proposals) {
    const path = changed.get(normalizeChangeReviewPath(proposal.path));
    if (!path) {
      dropped.push({ path: proposal.path, reason: "outside-changes" });
      continue;
    }
    let read = texts.get(path);
    if (!read) {
      read = await input.readFile(path);
      texts.set(path, read);
    }
    if ("error" in read) {
      dropped.push({ path, reason: read.error });
      continue;
    }
    const applied = applyChangeSimplifyEdit(read.text, proposal);
    if (!applied.ok) {
      dropped.push({ path, reason: applied.reason });
      continue;
    }
    // Edits of one file are validated against the file as it is, not chained: each one is reviewed
    // and applied on its own, and applying is checked again against the then-current text.
    const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, read.text, applied.text, undefined, undefined, { context: 3 });
    if (patch.length > CHANGE_SIMPLIFY_MAX_PATCH_LENGTH) {
      dropped.push({ path, reason: "too-large" });
      continue;
    }
    if (edits.length >= CHANGE_SIMPLIFY_MAX_EDITS) break;
    edits.push({
      id: `${input.idPrefix}${edits.length + 1}`,
      path,
      kind: proposal.kind,
      title: proposal.title,
      body: proposal.body,
      search: proposal.search,
      replace: proposal.replace,
      startLine: applied.startLine,
      endLine: applied.endLine,
      patch,
    });
  }
  return { edits, dropped };
}

/** Same path and same search text: the same edit proposed by two reviewers. */
function dedupeEdits(lists: ReadonlyArray<readonly ChangeSimplifyProposal[]>): ChangeSimplifyProposal[] {
  const seen = new Set<string>();
  const result: ChangeSimplifyProposal[] = [];
  for (const list of lists) {
    for (const edit of list) {
      const key = `${normalizeChangeReviewPath(edit.path)}\u0000${edit.search}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(edit);
    }
  }
  return result;
}

export async function simplifyChanges(
  runtime: AgentRuntimeInternal,
  request: ChangeReviewRequest,
  options: ChangeReviewOptions,
  normalize: (selection: ModelSelection) => ModelSelection,
): Promise<ChangeReviewResult> {
  const reviewers = request.reviewers ?? [];
  const models = reviewers.length > 0 ? resolveReviewerModels(runtime, reviewers, normalize) : [resolveReviewModel(runtime, normalize)];
  if (!models[0]) throw new Error("No model is available to simplify changes. Choose a model first.");
  const workspaceRoot = runtime.workspaceRoot;
  const messages = () => buildChangeSimplifyMessages({ sourceLabel: request.sourceLabel, workspaceRoot, files: request.files });
  const settled = await Promise.allSettled(
    models.map(async (resolved, index) => {
      const loop: ReviewerLoopOutcome = await runReviewerLoop(
        runtime,
        models.length > 1 && options.onProgress
          ? { ...options, onProgress: (progress) => options.onProgress!({ phase: progress.phase, detail: `Reviewer ${index + 1}${progress.detail ? `: ${progress.detail}` : ""}` }) }
          : options,
        resolved!,
        messages(),
      );
      const parsed = parseChangeSimplifyAnswer(loop.text);
      if (!parsed.ok) throw new Error(`The answer was not valid: ${parsed.error}`);
      return { loop, parsed };
    }),
  );
  options.signal.throwIfAborted();
  const done = settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
  if (done.length === 0) {
    const first = settled[0];
    throw first?.status === "rejected" ? first.reason : new Error("Every reviewer failed.");
  }
  const proposals = dedupeEdits(done.map((entry) => entry.parsed.edits));
  const fileSystemPort = runtime.fileSystemPort;
  const validated = await validateSimplifyProposals({
    proposals,
    changedPaths: request.files.map((file) => file.path),
    idPrefix: "s",
    readFile: async (path) => {
      const decision = await checkProjectPathContainment({ name: "Read", input: { file_path: path } }, workspaceRoot, (candidate) => realpath(candidate), "outside");
      if (!decision.allowed || !fileSystemPort) return { error: decision.allowed ? "unreadable" : "outside-project" };
      try {
        const read = await fileSystemPort.readTextFile({ path: join(workspaceRoot, path), maxBytes: SIMPLIFY_FILE_MAX_BYTES }, { signal: options.signal });
        if (read.truncated) return { error: "unreadable" };
        return { text: read.content };
      } catch {
        return { error: "unreadable" };
      }
    },
  });
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let costUsd: number | undefined;
  let requestCount = 0;
  let toolCallCount = 0;
  let droppedCount = validated.dropped.length;
  for (const entry of done) {
    usage.inputTokens += entry.loop.usage.inputTokens;
    usage.outputTokens += entry.loop.usage.outputTokens;
    usage.totalTokens += entry.loop.usage.totalTokens;
    if (entry.loop.costUsd !== undefined) costUsd = (costUsd ?? 0) + entry.loop.costUsd;
    requestCount += entry.loop.requestCount;
    toolCallCount += entry.loop.toolCallCount;
    droppedCount += entry.parsed.droppedCount;
  }
  const summaries = done.flatMap((entry) => (entry.parsed.summary ? [entry.parsed.summary] : []));
  runtime.logger?.info("Simplify changes finished", {
    event: "change_simplify.completed",
    reviewerCount: models.length,
    failedCount: models.length - done.length,
    editCount: validated.edits.length,
    droppedCount,
    droppedReasons: validated.dropped.map((entry) => entry.reason),
  });
  return {
    findings: [],
    ...(summaries.length > 0 ? { summary: summaries.join(" ").slice(0, 1_000) } : {}),
    droppedCount,
    model: modelOf(models[0].selection),
    usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    requestCount,
    toolCallCount,
    simplifyEdits: validated.edits,
  };
}
