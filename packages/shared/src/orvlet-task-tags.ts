// Row 3176 task tags (specs/app-control-tools.md, "Task-control tools"): organizational labels an
// agent or the user puts on a task. A leaf module with no reverse dependencies so the task meta
// schema, the app-control schemas and the services can all share one definition.
import { z } from "zod";

/** Each tag is a short trimmed word; a task carries at most twenty. */
export const orvletTaskTagsSchema = z.array(z.string().trim().min(1).max(40)).max(20);

/**
 * Trim, drop empties and remove case-insensitive duplicates, keeping the caller's order.
 * Bounds still come from {@link orvletTaskTagsSchema}; normalization only ever shrinks the list.
 */
export function normalizeOrvletTaskTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}
