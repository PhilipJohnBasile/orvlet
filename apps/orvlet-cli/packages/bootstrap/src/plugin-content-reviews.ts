/** Host-owned, bounded, one-use reviews; no scanned text is executable authority. */
import { randomUUID } from "node:crypto";
import { disposePreparedPluginContent, type PreparedPluginContent } from "@orvlet/adapters/plugins";
const MAX_REVIEWS = 4;
const REVIEW_TTL_MS = 15 * 60 * 1000;
interface Review { binding: string; expiresAt: number; prepared: PreparedPluginContent }
const reviews = new Map<string, Review>();
export async function retainPluginContentReview(binding: string, prepared: PreparedPluginContent) {
  const now = Date.now();
  const removed: PreparedPluginContent[] = [];
  // Reserve capacity before yielding to filesystem cleanup.
  for (const [id, review] of reviews) if (review.expiresAt <= now) { reviews.delete(id); removed.push(review.prepared); }
  while (reviews.size >= MAX_REVIEWS) { const [id, review] = reviews.entries().next().value!; reviews.delete(id); removed.push(review.prepared); }
  const reviewId = randomUUID(); const expiresAt = now + REVIEW_TTL_MS;
  reviews.set(reviewId, { binding, expiresAt, prepared });
  await Promise.all(removed.map(disposePreparedPluginContent));
  return { reviewId, expiresAt, complete: prepared.plugins.every((plugin) => plugin.scan.complete),
    plugins: prepared.plugins.map(({ id, scan }) => ({ id, ...scan })) };
}
export async function consumePluginContentReview(reviewId: string, binding: string): Promise<PreparedPluginContent> {
  const review = reviews.get(reviewId);
  if (!review || review.binding !== binding) throw new Error("This content review does not match the selected target. Review again.");
  reviews.delete(reviewId);
  if (review.expiresAt <= Date.now() || !review.prepared.plugins.every((plugin) => plugin.scan.complete)) {
    await disposePreparedPluginContent(review.prepared);
    throw new Error("This content review expired or has incomplete coverage. Review again.");
  }
  return review.prepared;
}
