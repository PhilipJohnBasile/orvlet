// Review feedback (specs/review-feedback.md): review comments kept with a task, the per-project
// artifact review policy and the `/codesearch` protocol. Runtime-validated on every side.
import { z } from "zod";
import { elementAnchorFields } from "./element-feedback.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// ---------------------------------------------------------------------------------------------
// Review comments
// ---------------------------------------------------------------------------------------------

export const REVIEW_COMMENT_BODY_MAX_CHARS = 4_000;
export const REVIEW_COMMENT_QUOTE_MAX_CHARS = 2_000;
export const REVIEW_COMMENT_PATH_MAX_CHARS = 1_024;
export const REVIEW_COMMENTS_MAX_PER_TASK = 500;

const pathSchema = z.string().trim().min(1).max(REVIEW_COMMENT_PATH_MAX_CHARS);
const quoteSchema = z.string().max(REVIEW_COMMENT_QUOTE_MAX_CHARS);
const lineSchema = z.number().int().min(1).max(10_000_000);

export const reviewCommentAnchorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("artifact"), path: pathSchema, quote: quoteSchema, versionHash: z.string().max(128).optional() }).strict(),
  z.object({ kind: z.literal("plan"), toolCallId: z.string().trim().min(1).max(256), quote: quoteSchema }).strict(),
  z
    .object({
      kind: z.literal("diff"),
      path: pathSchema,
      startLine: lineSchema,
      endLine: lineSchema,
      side: z.enum(["additions", "deletions"]),
      code: quoteSchema,
    })
    .strict(),
  z.object({ kind: z.literal("code"), path: pathSchema, startLine: lineSchema, endLine: lineSchema, code: quoteSchema }).strict(),
  // A node of a JSON / JSONC file: its RFC 6901 pointer, the line it starts on and its value as shown.
  z
    .object({
      kind: z.literal("json"),
      path: pathSchema,
      pointer: z.string().max(1_024),
      line: lineSchema,
      value: quoteSchema,
    })
    .strict(),
  // A generated image in the Image canvas (specs/image-canvas.md): the whole image, a point on it (fractions) or a pick.
  z
    .object({
      kind: z.literal("image"),
      path: pathSchema,
      point: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional(),
      keep: z.literal(true).optional(),
    })
    .strict(),
  // One element of a local file: text range, sheet cell, slide object or image region (specs/element-feedback.md).
  z.object(elementAnchorFields).strict(),
]);
export type ReviewCommentAnchor = z.infer<typeof reviewCommentAnchorSchema>;

export const reviewCommentBodySchema = z.string().trim().min(1).max(REVIEW_COMMENT_BODY_MAX_CHARS);

export const REVIEW_COMMENT_REPLY_MAX_CHARS = 2_000;

/** The agent's reply to a delivered comment (specs/element-feedback.md, "Agent reply"); `askedQuestion` marks "needs you". */
export const reviewCommentAgentReplySchema = z
  .object({
    text: z.string().trim().min(1).max(REVIEW_COMMENT_REPLY_MAX_CHARS),
    askedQuestion: z.boolean(),
    at: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ReviewCommentAgentReply = z.infer<typeof reviewCommentAgentReplySchema>;

export const reviewCommentSchema = z
  .object({
    id: z.string().min(1).max(64),
    anchor: reviewCommentAnchorSchema,
    body: reviewCommentBodySchema,
    status: z.enum(["open", "resolved"]),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    sentAt: z.number().int().nonnegative().optional(),
    /** The chat (task id) the comment was delivered to; the agent of that chat may resolve it. */
    deliveredTo: z.string().min(1).max(256).optional(),
    /** Written only by the agent the comment was delivered to; cleared when the comment is sent again. Optional: older files lack it. */
    agentReply: reviewCommentAgentReplySchema.optional(),
  })
  .strict();
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const reviewCommentFileSchema = z
  .object({ version: z.literal(1), comments: z.array(reviewCommentSchema).max(REVIEW_COMMENTS_MAX_PER_TASK) })
  .strict();
export type ReviewCommentFile = z.infer<typeof reviewCommentFileSchema>;

/** Cuts a selection to the stored quote length, marking the cut with "…". */
export function clampReviewQuote(text: string): string {
  return text.length <= REVIEW_COMMENT_QUOTE_MAX_CHARS ? text : `${text.slice(0, REVIEW_COMMENT_QUOTE_MAX_CHARS - 1)}…`;
}

// ---------------------------------------------------------------------------------------------
// Artifact review policy
// ---------------------------------------------------------------------------------------------

export const ARTIFACT_REVIEW_DEFAULT_MIN_LINES = 50;
export const ARTIFACT_REVIEW_MAX_MIN_LINES = 100_000;
/** Pseudo-tool name of the review pause's permission request. */
export const ARTIFACT_REVIEW_TOOL_NAME = "ArtifactReview";
/** Text files the review policy covers (the artifact kinds the agent writes as text). */
export const ARTIFACT_REVIEW_EXTENSIONS: readonly string[] = [".html", ".htm", ".svg", ".md", ".markdown", ".mmd", ".mermaid"];

export const artifactReviewPolicySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("never") }).strict(),
  z.object({ mode: z.literal("always") }).strict(),
  z
    .object({ mode: z.literal("overLines"), minChangedLines: z.number().int().min(1).max(ARTIFACT_REVIEW_MAX_MIN_LINES) })
    .strict(),
]);
export type ArtifactReviewPolicy = z.infer<typeof artifactReviewPolicySchema>;

/** A missing or invalid value reads as `never` (the default, existing behavior). */
export function parseArtifactReviewPolicy(value: unknown): ArtifactReviewPolicy {
  const parsed = artifactReviewPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : { mode: "never" };
}

export function isArtifactReviewPath(path: string): boolean {
  const lower = path.toLowerCase();
  return ARTIFACT_REVIEW_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** Whether a write of `changedLines` lines to an artifact file pauses for review. */
export function artifactReviewRequired(policy: ArtifactReviewPolicy, changedLines: number): boolean {
  if (policy.mode === "always") return true;
  if (policy.mode === "overLines") return changedLines > policy.minChangedLines;
  return false;
}

// ---------------------------------------------------------------------------------------------
// /codesearch
// ---------------------------------------------------------------------------------------------

export const CODE_SEARCH_METHOD = "workspace/codeSearch";
export const CODE_SEARCH_MAX_RESULTS = 500;
export const CODE_SEARCH_MAX_LINE_CHARS = 300;

export const orvletCodeSearchParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    pattern: z.string().min(1).max(500),
    glob: z.string().trim().min(1).max(200).optional(),
    ignoreCase: z.boolean().optional(),
    literal: z.boolean().optional(),
  })
  .strict();
export type OrvletCodeSearchParams = z.infer<typeof orvletCodeSearchParamsSchema>;

export const orvletCodeSearchResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      matches: z
        .array(z.object({ path: z.string(), line: z.number().int().min(1), text: z.string().max(CODE_SEARCH_MAX_LINE_CHARS + 1) }).strict())
        .max(CODE_SEARCH_MAX_RESULTS),
      truncated: z.boolean(),
      secretFilesLeftOut: z.number().int().nonnegative(),
      durationMs: z.number().nonnegative(),
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string() }).strict(),
]);
export type OrvletCodeSearchResult = z.infer<typeof orvletCodeSearchResultSchema>;
