import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { ContentReviewScan } from "@orvlet/shared/node/plugin-content-review";
import type { OrvletPluginContentReview } from "@orvlet/shared";

const MAX_REVIEWS = 4;
const REVIEW_TTL_MS = 15 * 60 * 1000;

export interface PreparedSettingsSyncContent {
  category: "skills" | "plugins";
  agent: string;
  sourcePath: string;
  stagedPath: string;
  importMode: "copy" | "symlink";
  digest: string;
  metadataDigest: string;
}

interface RetainedReview {
  binding: string;
  expiresAt: number;
  root: string;
  content: PreparedSettingsSyncContent[];
  report: OrvletPluginContentReview;
}

const reviews = new Map<string, RetainedReview>();

async function dispose(review: RetainedReview): Promise<void> {
  await rm(review.root, { recursive: true, force: true });
}

async function prune(now = Date.now(), reserveSlot = false): Promise<void> {
  const removed: RetainedReview[] = [];
  for (const [id, review] of reviews) {
    if (review.expiresAt <= now) {
      reviews.delete(id);
      removed.push(review);
    }
  }
  while (reviews.size > MAX_REVIEWS - (reserveSlot ? 1 : 0)) {
    const oldest = reviews.entries().next().value as [string, RetainedReview] | undefined;
    if (!oldest) break;
    reviews.delete(oldest[0]);
    removed.push(oldest[1]);
  }
  await Promise.all(removed.map(dispose));
}

export async function retainSettingsSyncContentReview(input: {
  binding: string;
  root: string;
  content: PreparedSettingsSyncContent[];
  scans: Array<{ id: string; scan: ContentReviewScan }>;
}): Promise<OrvletPluginContentReview> {
  const now = Date.now();
  // Reserve capacity before yielding to filesystem cleanup.
  const cleanup = prune(now, true);
  const reviewId = randomUUID();
  const expiresAt = now + REVIEW_TTL_MS;
  const report: OrvletPluginContentReview = {
    reviewId,
    expiresAt,
    complete: input.scans.every(({ scan }) => scan.complete),
    plugins: input.scans.map(({ id, scan }) => ({ id, ...scan })),
  };
  reviews.set(reviewId, { ...input, expiresAt, report });
  await cleanup;
  return report;
}

export async function consumeSettingsSyncContentReview(
  reviewId: string,
  binding: string,
): Promise<{ root: string; content: PreparedSettingsSyncContent[] }> {
  await prune();
  const review = reviews.get(reviewId);
  if (!review || review.binding !== binding) {
    throw new Error("This content review does not match the selected import. Review again.");
  }
  reviews.delete(reviewId);
  if (!review.report.complete || review.expiresAt <= Date.now()) {
    await dispose(review);
    throw new Error("This content review expired or has incomplete coverage. Review again.");
  }
  return { root: review.root, content: review.content };
}

export async function discardSettingsSyncContentReview(reviewId: string, binding: string): Promise<void> {
  const review = reviews.get(reviewId);
  if (!review || review.binding !== binding) return;
  reviews.delete(reviewId);
  await dispose(review);
}

export async function disposeSettingsSyncContentRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}
