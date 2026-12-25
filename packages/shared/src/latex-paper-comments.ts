/**
 * Reviewable coauthor comments for the LaTeX paper workspace (specs/latex-paper-workspace.md,
 * "Review comments"): store and bundle schemas, quote anchoring and bundle merge. Pure.
 */
import { z } from "zod";

const isoTime = z.string().datetime({ offset: true });
const id = z.string().regex(/^[A-Za-z0-9-]{8,64}$/u);
const author = z.string().trim().min(1).max(80);
const body = z.string().min(1).max(4000);
const relativePath = z.string().min(1).max(1024).refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), "must be a project-relative path");

export const paperCommentReplySchema = z.object({ id, author, body, createdAt: isoTime }).strict();
export type PaperCommentReply = z.infer<typeof paperCommentReplySchema>;

export const paperCommentAnchorSchema = z
  .object({
    quote: z.string().min(1).max(2000),
    prefix: z.string().max(32),
    suffix: z.string().max(32),
    line: z.number().int().min(1),
  })
  .strict();
export type PaperCommentAnchor = z.infer<typeof paperCommentAnchorSchema>;

export const paperCommentSchema = z
  .object({
    id,
    file: relativePath,
    anchor: paperCommentAnchorSchema,
    author,
    body,
    createdAt: isoTime,
    status: z.enum(["open", "resolved"]),
    statusChangedAt: isoTime,
    statusChangedBy: author,
    replies: z.array(paperCommentReplySchema).max(500),
  })
  .strict();
export type PaperComment = z.infer<typeof paperCommentSchema>;

export const paperCommentStoreSchema = z
  .object({
    object: z.literal("orvlet.paper-comments"),
    version: z.literal(1),
    comments: z.array(paperCommentSchema).max(10000),
  })
  .strict();
export type PaperCommentStore = z.infer<typeof paperCommentStoreSchema>;

export const paperReviewBundleSchema = z
  .object({
    object: z.literal("orvlet.paper-review-bundle"),
    version: z.literal(1),
    exportedAt: isoTime,
    exportedBy: z.string().max(200),
    files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/u)),
    comments: z.array(paperCommentSchema).max(10000),
  })
  .strict();
export type PaperReviewBundle = z.infer<typeof paperReviewBundleSchema>;

export const emptyPaperCommentStore = (): PaperCommentStore => ({ object: "orvlet.paper-comments", version: 1, comments: [] });

export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (text.charCodeAt(index) === 10) line += 1;
  return line;
}

function occurrences(text: string, quote: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) found.push(at);
  return found;
}

/** Builds an anchor for the `occurrence`-th (1-based) match of `quote`. */
export function createPaperCommentAnchor(text: string, quote: string, occurrence?: number): PaperCommentAnchor {
  const found = occurrences(text, quote);
  if (found.length === 0) throw new Error("The quote does not occur in the file.");
  if (found.length > 1 && occurrence === undefined) {
    throw new Error(`The quote occurs ${found.length} times; pass --occurrence 1..${found.length}.`);
  }
  const index = (occurrence ?? 1) - 1;
  const at = found[index];
  if (at === undefined) throw new Error(`--occurrence must be between 1 and ${found.length}.`);
  return {
    quote,
    prefix: text.slice(Math.max(0, at - 32), at),
    suffix: text.slice(at + quote.length, at + quote.length + 32),
    line: lineOf(text, at),
  };
}

const commonSuffixLength = (left: string, right: string) => {
  let count = 0;
  while (count < left.length && count < right.length && left[left.length - 1 - count] === right[right.length - 1 - count]) count += 1;
  return count;
};
const commonPrefixLength = (left: string, right: string) => {
  let count = 0;
  while (count < left.length && count < right.length && left[count] === right[count]) count += 1;
  return count;
};

export interface ResolvedPaperAnchor {
  state: "anchored" | "moved" | "orphaned";
  line: number;
  offset?: number;
}

/** Finds the anchor in the current text: best prefix+suffix context, then nearest recorded line. */
export function resolvePaperCommentAnchor(text: string | undefined, anchor: PaperCommentAnchor): ResolvedPaperAnchor {
  if (text === undefined) return { state: "orphaned", line: anchor.line };
  const found = occurrences(text, anchor.quote);
  if (found.length === 0) return { state: "orphaned", line: anchor.line };
  let best: { offset: number; context: number; distance: number; line: number } | undefined;
  for (const offset of found) {
    const line = lineOf(text, offset);
    const context =
      commonSuffixLength(text.slice(Math.max(0, offset - anchor.prefix.length), offset), anchor.prefix) +
      commonPrefixLength(text.slice(offset + anchor.quote.length, offset + anchor.quote.length + anchor.suffix.length), anchor.suffix);
    const distance = Math.abs(line - anchor.line);
    if (!best || context > best.context || (context === best.context && distance < best.distance)) best = { offset, context, distance, line };
  }
  const chosen = best as { offset: number; line: number };
  return { state: chosen.line === anchor.line ? "anchored" : "moved", line: chosen.line, offset: chosen.offset };
}

export interface PaperBundleMergeResult {
  store: PaperCommentStore;
  added: number;
  updated: number;
  unchanged: number;
}

export class PaperCommentConflictError extends Error {}

const sameIdentity = (left: PaperComment, right: PaperComment) =>
  left.file === right.file && left.anchor.quote === right.anchor.quote && left.body === right.body && left.author === right.author && left.createdAt === right.createdAt;

/** Merges a review bundle into the local store (specs/latex-paper-workspace.md). Idempotent. */
export function mergePaperReviewBundle(store: PaperCommentStore, bundle: PaperReviewBundle): PaperBundleMergeResult {
  const byId = new Map(store.comments.map((comment) => [comment.id, comment]));
  const merged = store.comments.map((comment) => ({ ...comment, replies: [...comment.replies] }));
  const index = new Map(merged.map((comment, position) => [comment.id, position]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const incoming of bundle.comments) {
    const local = byId.get(incoming.id);
    if (!local) {
      merged.push({ ...incoming, replies: [...incoming.replies] });
      index.set(incoming.id, merged.length - 1);
      byId.set(incoming.id, incoming);
      added += 1;
      continue;
    }
    if (!sameIdentity(local, incoming)) {
      throw new PaperCommentConflictError(`Comment ${incoming.id} has a different file, quote, author or body in the bundle; nothing was imported.`);
    }
    const target = merged[index.get(incoming.id) as number] as PaperComment;
    let changed = false;
    const replyIds = new Set(target.replies.map((reply) => reply.id));
    for (const reply of incoming.replies) {
      const existing = target.replies.find((item) => item.id === reply.id);
      if (existing) {
        if (existing.body !== reply.body || existing.author !== reply.author || existing.createdAt !== reply.createdAt) {
          throw new PaperCommentConflictError(`Reply ${reply.id} differs in the bundle; nothing was imported.`);
        }
        continue;
      }
      if (!replyIds.has(reply.id)) {
        target.replies.push(reply);
        replyIds.add(reply.id);
        changed = true;
      }
    }
    target.replies.sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : left.id < right.id ? -1 : 1));
    if (Date.parse(incoming.statusChangedAt) > Date.parse(target.statusChangedAt)) {
      target.status = incoming.status;
      target.statusChangedAt = incoming.statusChangedAt;
      target.statusChangedBy = incoming.statusChangedBy;
      changed = true;
    }
    if (changed) updated += 1;
    else unchanged += 1;
  }
  return { store: { object: "orvlet.paper-comments", version: 1, comments: merged }, added, updated, unchanged };
}
