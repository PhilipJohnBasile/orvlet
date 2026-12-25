// Row 3176 (specs/app-control-tools.md, "Task tags"): the tag ceiling and normalization.
// Run: pnpm exec tsx --test packages/shared/test/taskTags.row3176.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeOrvletTaskTags, orvletTaskTagsSchema } from "../src/orvlet-task-tags.js";

test("normalize trims, drops empties and deduplicates case-insensitively, keeping order", () => {
  assert.deepEqual(normalizeOrvletTaskTags([" Release ", "", "release", "NOW", "  ", "now "]), ["Release", "NOW"]);
});

test("the schema accepts up to twenty short tags and refuses anything beyond", () => {
  const ok = Array.from({ length: 20 }, (_, index) => `tag-${index}`);
  assert.deepEqual(orvletTaskTagsSchema.parse(ok), ok);
  assert.equal(orvletTaskTagsSchema.safeParse([...ok, "one-too-many"]).success, false);
  assert.equal(orvletTaskTagsSchema.safeParse(["x".repeat(41)]).success, false);
  assert.equal(orvletTaskTagsSchema.safeParse(["   "]).success, false, "an untrimmed blank is not a tag");
  assert.equal(orvletTaskTagsSchema.safeParse(["ok", 7]).success, false);
});

test("normalization never grows the list past the schema ceiling", () => {
  const doubled = Array.from({ length: 20 }, (_, index) => `tag-${index}`).map((tag) => ` ${tag.toUpperCase()} `);
  doubled.push(...doubled.slice(0, 5));
  const normalized = normalizeOrvletTaskTags(doubled);
  assert.equal(normalized.length, 20);
  assert.deepEqual(orvletTaskTagsSchema.parse(normalized), normalized);
});
