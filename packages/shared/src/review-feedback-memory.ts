// Pull-request review feedback as revision-bound project memory (row 1714;
// specs/review-feedback-memory.md): a resolved review comment bound to the commit and the symbol it
// addressed, the memory text made from it, and the check that decides at recall time whether the
// symbol is unchanged (recalled, with the match that caused it) or changed (suppressed). Pure: the
// caller passes the hash function; no I/O.
//
// The approach follows an earlier graph-memory project by the same author (`review_ingest.py`,
// `temporal.py`, `explain.py`, `symbol_diff.py`; MIT, https://github.com/PhilipJohnBasile/
// an earlier project by the same author): review threads become source-bound memory nodes with the reviewed commit,
// superseded evidence leaves the default context, and every memory can say where it came from. The
// code is Orvlet's.
import { z } from "zod";

export const REVIEW_FEEDBACK_MAX_COMMENTS = 50;
export const REVIEW_FEEDBACK_BODY_MAX_CHARS = 2_000;

export const reviewFeedbackSymbolSchema = z
  .object({
    /** Qualified name (`Store.set`). */
    name: z.string().min(1).max(300),
    kind: z.string().min(1).max(40),
    /** The definition's first line, trimmed, at the bound commit. */
    signature: z.string().min(1).max(300),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    /** SHA-256 of the definition's lines (each right-trimmed, joined with "\n") at the bound commit. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type ReviewFeedbackSymbol = z.infer<typeof reviewFeedbackSymbolSchema>;

export const reviewFeedbackBindingSchema = z
  .object({
    version: z.literal(1),
    /** `owner/repo` on its host. */
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u).max(200),
    host: z.string().min(1).max(200),
    pullRequest: z.number().int().positive(),
    /** The thread's first comment. */
    commentId: z.string().min(1).max(100),
    url: z.string().url().max(2_000),
    author: z.string().min(1).max(100),
    resolvedBy: z.string().max(100).optional(),
    body: z.string().min(1).max(REVIEW_FEEDBACK_BODY_MAX_CHARS),
    /** The commit whose symbol the memory is bound to: the pull request's head after the review. */
    commit: z.string().regex(/^[0-9a-f]{40,64}$/u),
    /** The commit the comment was written on. */
    commentedCommit: z.string().regex(/^[0-9a-f]{40,64}$/u),
    /** The repository's top folder on this Mac (absolute); the recall check reads `root/path`. */
    root: z.string().min(1).max(4_096).refine((value) => value.startsWith("/"), "Use an absolute folder"),
    path: z.string().min(1).max(4_096).refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), "Use a path inside the repository"),
    line: z.number().int().min(1),
    symbol: reviewFeedbackSymbolSchema,
  })
  .strict();
export type ReviewFeedbackBinding = z.infer<typeof reviewFeedbackBindingSchema>;

/** The text the binding hashes: the definition's lines, right-trimmed, joined with "\n". */
export function reviewSymbolText(lines: readonly string[], startLine: number, endLine: number): string {
  return lines.slice(startLine - 1, endLine).map((line) => line.replace(/\s+$/u, "")).join("\n");
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

/** The memory's file name: `review-<repo>-<pr>-<comment id>` (at most 64 characters). */
export function reviewFeedbackMemoryName(binding: Pick<ReviewFeedbackBinding, "repository" | "pullRequest" | "commentId">): string {
  const tail = `-${binding.pullRequest}-${slug(binding.commentId).slice(-20)}`;
  const head = `review-${slug(binding.repository.split("/")[1] ?? binding.repository)}`.slice(0, 64 - tail.length);
  return `${head}${tail}`.replace(/-+/gu, "-");
}

export function reviewFeedbackDescription(binding: ReviewFeedbackBinding): string {
  const first = binding.body.replace(/\s+/gu, " ").trim();
  const summary = first.length > 140 ? `${first.slice(0, 139)}…` : first;
  return `Review of ${binding.symbol.name} (${binding.path}): ${summary}`.slice(0, 300);
}

export function reviewFeedbackBody(binding: ReviewFeedbackBinding): string {
  return [
    `A reviewer's resolved comment on ${binding.repository}#${binding.pullRequest} about \`${binding.symbol.name}\` in ${binding.path}.`,
    "",
    `> ${binding.body.trim().replace(/\n/gu, "\n> ")}`,
    "",
    `**Why:** ${binding.author} raised this in review and the thread was resolved${binding.resolvedBy ? ` by ${binding.resolvedBy}` : ""}.`,
    `**How to apply:** follow it when changing \`${binding.symbol.name}\`; it stops being recalled once that symbol changes after commit ${binding.commit.slice(0, 12)}.`,
  ].join("\n");
}

export type ReviewBindingCheck =
  | { state: "unchanged"; line: number }
  | { state: "changed"; reason: string }
  | { state: "missing"; reason: string };

/**
 * Whether the bound symbol is unchanged in `text` (the file now): its signature line is found and the
 * definition's lines from there hash to the bound hash. A moved but unchanged symbol is unchanged.
 */
export function checkReviewBinding(text: string | undefined, symbol: ReviewFeedbackSymbol, hash: (text: string) => string): ReviewBindingCheck {
  if (text === undefined) return { state: "missing", reason: "the file no longer exists" };
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const length = symbol.endLine - symbol.startLine + 1;
  let signatureSeen = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim() !== symbol.signature) continue;
    signatureSeen = true;
    if (hash(reviewSymbolText(lines, index + 1, index + length)) === symbol.sha256) return { state: "unchanged", line: index + 1 };
  }
  return signatureSeen
    ? { state: "changed", reason: `${symbol.name} changed since the reviewed commit` }
    : { state: "missing", reason: `${symbol.name} is no longer in the file (renamed, moved or removed)` };
}

/** The provenance line every recall of a review memory carries. */
export function reviewFeedbackProvenance(binding: ReviewFeedbackBinding, check: Extract<ReviewBindingCheck, { state: "unchanged" }>): string {
  return `From review comment ${binding.url} by ${binding.author} on ${binding.repository}#${binding.pullRequest}; bound to ${binding.symbol.name} in ${binding.path} at commit ${binding.commit.slice(0, 12)}; match: the symbol is unchanged since then (sha256 ${binding.symbol.sha256.slice(0, 12)}, now at line ${check.line}).`;
}

// ---- Host wire types (IMemoryService) ----

export interface ReviewFeedbackPreview {
  repository: string;
  pullRequest: number;
  title?: string;
  headCommit: string;
  bindings: ReviewFeedbackBinding[];
  /** Resolved threads that cannot become a memory, with the reason. */
  skipped: Array<{ url?: string; path?: string; reason: string }>;
  /** Unresolved threads are never used. */
  unresolvedThreads: number;
}
