// Image canvas (specs/image-canvas.md): pure helpers over the task's review comments. Comments and
// picks are `image` review comments; nothing here stores or sends anything.
import type { ReviewComment, ReviewCommentAnchor } from "@orvlet/shared";

export type ImageAnchor = Extract<ReviewCommentAnchor, { kind: "image" }>;
export type ImageComment = ReviewComment & { anchor: ImageAnchor };

export const IMAGE_CANVAS_MAX_IMAGES = 12;
export const KEEP_COMMENT_BODY = "Keep this version";
/** Fraction of the image one arrow key press moves the crosshair. */
export const POINT_STEP = 0.05;

export interface ImageCanvasPoint {
  x: number;
  y: number;
}

export interface ImageCanvasEdit {
  path: string;
  commentIds: string[];
  prompt: string;
}

export function isImageComment(comment: ReviewComment): comment is ImageComment {
  return comment.anchor.kind === "image";
}

export function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function nudgePoint(point: ImageCanvasPoint, dx: number, dy: number): ImageCanvasPoint {
  const step = (value: number, delta: number) => Math.round(clampFraction(value + delta * POINT_STEP) * 1000) / 1000;
  return { x: step(point.x, dx), y: step(point.y, dy) };
}

export function commentsForImage(comments: readonly ReviewComment[], path: string): ImageComment[] {
  return comments.filter((comment): comment is ImageComment => isImageComment(comment) && comment.anchor.path === path && !comment.anchor.keep);
}

export function pickForImage(comments: readonly ReviewComment[], path: string): ImageComment | undefined {
  return comments.find((comment): comment is ImageComment => isImageComment(comment) && comment.anchor.path === path && comment.anchor.keep === true);
}

export function keptPaths(comments: readonly ReviewComment[]): string[] {
  return comments.filter((comment): comment is ImageComment => isImageComment(comment) && comment.anchor.keep === true).map((comment) => comment.anchor.path);
}

export function imageAnchor(path: string, point?: ImageCanvasPoint | null): ImageAnchor {
  return point ? { kind: "image", path, point: { x: clampFraction(point.x), y: clampFraction(point.y) } } : { kind: "image", path };
}

export function pickAnchor(path: string): ImageAnchor {
  return { kind: "image", path, keep: true };
}

const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

export function describePin(anchor: ImageAnchor): string {
  return anchor.point ? `${percent(anchor.point.x)} from the left, ${percent(anchor.point.y)} from the top` : "whole image";
}

/** The comments an edit would carry: open and not sent yet, oldest first. */
export function pendingComments(comments: readonly ReviewComment[], path: string): ImageComment[] {
  return commentsForImage(comments, path)
    .filter((comment) => comment.status === "open" && comment.sentAt === undefined)
    .sort((left, right) => left.createdAt - right.createdAt);
}

/** One prompt per image that has pending comments, in the order the images are shown. */
export function composeImageEdits(comments: readonly ReviewComment[], paths: readonly string[]): ImageCanvasEdit[] {
  const edits: ImageCanvasEdit[] = [];
  for (const path of paths) {
    const pending = pendingComments(comments, path);
    if (pending.length === 0) continue;
    const lines = pending.map((comment, index) =>
      comment.anchor.point
        ? `${index + 1}. Point (${describePin(comment.anchor)}): ${comment.body.trim()}`
        : `${index + 1}. Whole image: ${comment.body.trim()}`,
    );
    const prompt = [
      `Edit the generated image \`${path}\` with the GenerateImage tool: pass it as sourcePath and save the result as a new file beside it. Do not overwrite the original.`,
      "Requested changes to this image only:",
      ...lines,
    ].join("\n");
    edits.push({ path, commentIds: pending.map((comment) => comment.id), prompt });
  }
  return edits;
}
