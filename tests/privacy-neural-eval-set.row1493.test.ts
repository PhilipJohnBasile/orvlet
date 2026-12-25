// Run with: pnpm exec tsx --test tests/privacy-neural-eval-set.row1493.test.ts
// Row 1493 (specs/privacy-filter.md, "Neural evaluation set"): the versioned evaluation set of the
// neural lane is well formed (every gold span is the text at its offsets, spans do not overlap within a
// sample), covers what the audit asks for (public names, accented Latin, CJK, right-to-left scripts,
// overlapping spans next to deterministic detections, long text over 8,000 characters, code), and is
// exactly what its generator writes. The engine run itself is tests/privacy-neural-engine-row1493.test.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { detectPrivacyFilterSpans, PRIVACY_FILTER_CATEGORIES, PRIVACY_FILTER_NEURAL_CATEGORIES } from "../packages/shared/src/privacy-filter/index.ts";

const repo = resolve(import.meta.dirname, "..");
const FIXTURE = join(repo, "tests/fixtures/privacy-filter/neural-eval-v1.json");
const GENERATOR = join(repo, "tests/fixtures/privacy-filter/generate-neural-eval-v1.mjs");

interface EvalSet {
  version: number;
  categories: string[];
  counts: { samples: number; gold: Record<string, number> };
  samples: Array<{ id: string; group: string; language: string; text: string; gold: Array<{ start: number; end: number; category: string; value: string }> }>;
}

test("the evaluation set is well formed and covers the audited cases", async () => {
  const set = JSON.parse(await readFile(FIXTURE, "utf8")) as EvalSet;
  assert.equal(set.version, 1);
  assert.deepEqual(set.categories, [...PRIVACY_FILTER_NEURAL_CATEGORIES]);
  assert.equal(set.samples.length, set.counts.samples);
  assert.ok(set.samples.length >= 150, `${set.samples.length} samples`);
  assert.equal(new Set(set.samples.map((item) => item.id)).size, set.samples.length, "ids are unique");
  for (const item of set.samples) {
    let last = -1;
    for (const span of [...item.gold].sort((a, b) => a.start - b.start)) {
      assert.equal(item.text.slice(span.start, span.end), span.value, `${item.id}: gold offsets`);
      assert.ok(span.start >= last, `${item.id}: gold spans do not overlap`);
      assert.ok((PRIVACY_FILTER_NEURAL_CATEGORIES as readonly string[]).includes(span.category));
      last = span.end;
    }
  }
  const group = (name: string) => set.samples.filter((item) => item.group === name);
  assert.ok(group("public").length >= 20, "public names");
  assert.ok(group("unicode-latin").length >= 15, "accented Latin");
  assert.ok(group("unicode-cjk").some((item) => /[\u4e00-\u9fff]/u.test(item.text)) && group("unicode-cjk").some((item) => /[\uac00-\ud7af]/u.test(item.text)) && group("unicode-cjk").some((item) => /[\u3040-\u30ff]/u.test(item.text)), "Chinese, Korean and Japanese");
  assert.ok(group("unicode-rtl").some((item) => /[؀-ۿ]/u.test(item.text)) && group("unicode-rtl").some((item) => /[֐-׿]/u.test(item.text)), "Arabic and Hebrew");
  assert.ok(group("long").length >= 3 && group("long").every((item) => item.text.length > 8_000 && item.gold.length >= 6), "long text over 8,000 characters");
  assert.ok(group("code").filter((item) => item.gold.length === 0).length >= 10 && group("code").some((item) => item.gold.length > 0), "code negatives and code with names");
  assert.ok(group("negative").every((item) => item.gold.length === 0));
  // Overlap: samples where a deterministic detection sits next to a labelled span.
  const overlapWithDeterministic = group("overlap").filter((item) => detectPrivacyFilterSpans(item.text, { categories: PRIVACY_FILTER_CATEGORIES, terms: [] }).length > 0);
  assert.ok(overlapWithDeterministic.length >= 5, `deterministic detections in ${overlapWithDeterministic.length} overlap samples`);
  for (const category of PRIVACY_FILTER_NEURAL_CATEGORIES) assert.ok((set.counts.gold[category] ?? 0) >= 10, `${category} gold spans`);
});

test("the committed evaluation set is exactly what its generator writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-neural-eval-"));
  try {
    execFileSync(process.execPath, [GENERATOR, join(dir, "out.json")], { stdio: "ignore" });
    assert.equal(await readFile(join(dir, "out.json"), "utf8"), await readFile(FIXTURE, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
