// Run with: pnpm exec tsx --test tests/dataset-duplicates.row2799.test.ts
// Row 2799 (specs/dataset-preparation.md, "Duplicates and contamination"): exact and near-duplicate rows and rows that
// overlap benchmark files are listed as issues (never silently dropped), excluded only on the user's explicit review,
// and the source files stay untouched.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findContaminatedRows, findDuplicateRows, wordShingles, type DatasetAssemblyPlan } from "../packages/shared/src/train-and-export/index.ts";
import { DatasetPreparationService } from "../packages/desktop/src/main/training/datasetPreparation.ts";

const base = "the quick brown fox jumps over the lazy dog while the sun sets slowly behind the distant hills tonight";

test("exact duplicates ignore case and spacing; near-duplicates need the threshold; the first row is kept", () => {
  const rows = [
    { rowId: "0:1", text: base },
    { rowId: "0:2", text: `  ${base.toUpperCase()}\n` },
    { rowId: "0:3", text: base.replace("tonight", "this evening") },
    { rowId: "0:4", text: "a completely different sentence about training small language models on a laptop at home today" },
  ];
  assert.deepEqual(findDuplicateRows(rows).map((f) => [f.rowId, f.of, f.kind]), [["0:2", "0:1", "exact"]]);
  const near = findDuplicateRows(rows, { nearThreshold: 0.6 });
  assert.deepEqual(near.map((f) => [f.rowId, f.of, f.kind]), [["0:2", "0:1", "exact"], ["0:3", "0:1", "near"]]);
  assert.ok(near[1]!.similarity >= 0.6 && near[1]!.similarity < 1);
  assert.deepEqual(findDuplicateRows(rows, { nearThreshold: 0.99 }).map((f) => f.rowId), ["0:2"]);
  assert.deepEqual(wordShingles("one two three", 5), ["one two three"]);
  assert.deepEqual(wordShingles("", 5), []);
});

test("contamination flags rows whose 8-word runs appear in the reference texts, and says which run", () => {
  const benchmark = ["Question: what is the capital of France and why did it become the capital city in history?"];
  const rows = [
    { rowId: "0:1", text: "Question: what is the capital of France and why did it become the capital city in history? Paris." },
    { rowId: "0:2", text: "An unrelated row about sorting arrays in place with a stable algorithm for large inputs of data." },
  ];
  const found = findContaminatedRows(rows, benchmark);
  assert.deepEqual(found.map((f) => f.rowId), ["0:1"]);
  assert.ok(found[0]!.overlap >= 0.5 && found[0]!.sample.split(" ").length === 8);
  assert.deepEqual(findContaminatedRows(rows, []), []);
});

test("through the preparation service: duplicates and benchmark overlap are issues, excluded on review, sources untouched", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dups-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new DatasetPreparationService(join(root, "prepared"));
  const lines = Array.from({ length: 24 }, (_, i) => ({ question: `Distinct question number ${i} about topic ${i * 7}`, answer: `Answer ${i}` }));
  lines.push({ question: lines[3]!.question.toUpperCase(), answer: lines[3]!.answer });
  lines.push({ question: "What is the boiling point of water at sea level in degrees celsius on a standard day", answer: "100" });
  const source = join(root, "train.jsonl");
  const bench = join(root, "bench.jsonl");
  const sourceText = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(source, sourceText);
  await writeFile(bench, JSON.stringify({ question: "What is the boiling point of water at sea level in degrees celsius on a standard day", answer: "100" }) + "\n");
  const mapping = { format: "completions", prompt: "question", completion: "answer" } as const;
  const plan: DatasetAssemblyPlan = {
    sources: [{ path: source, split: "train", mapping }],
    mode: "automatic", seed: 7, validPercent: 10, testPercent: 10, createMissingHoldouts: true, excludedRows: [],
    duplicateCheck: { near: 0.8 }, contaminationSources: [{ path: bench, mapping }],
  };
  const review = await service.review(plan);
  assert.equal(review.ok, false);
  const messages = review.issues.map((issue) => `${issue.rowId} ${issue.message}`);
  assert.ok(messages.some((m) => m.startsWith("0:25 Exact duplicate of row 0:4")), messages.join("\n"));
  assert.ok(messages.some((m) => m.startsWith("0:26 Overlaps the benchmark")), messages.join("\n"));
  assert.equal(review.checkSources?.length, 1);
  await assert.rejects(service.prepare(review.id), /error-free/u);

  const clean = await service.review({ ...plan, excludedRows: ["0:25", "0:26"] }, review.id);
  assert.equal(clean.ok, true);
  assert.equal(clean.excluded, 2);
  assert.equal(await readFile(source, "utf8"), sourceText, "the originals are never touched");
  const benchText = await readFile(bench, "utf8");
  await writeFile(bench, JSON.stringify({ question: "something else entirely", answer: "x" }) + "\n");
  await assert.rejects(service.prepare(clean.id), /changed since review/u);
  await writeFile(bench, benchText);
  const prepared = await service.prepare(clean.id);
  const loaded = await service.load(prepared.id);
  const all = Object.values(loaded.contents).join("\n");
  assert.ok(!all.includes("DISTINCT QUESTION NUMBER 3") && !all.includes("boiling point"));
});

test("without the options nothing is flagged (no implicit deduplication)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dups-off-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new DatasetPreparationService(join(root, "prepared"));
  const source = join(root, "train.jsonl");
  const row = { question: "Same question repeated here for the test", answer: "Same" };
  await writeFile(source, Array.from({ length: 12 }, (_, i) => JSON.stringify(i < 2 ? row : { question: `Q ${i}`, answer: `A ${i}` })).join("\n") + "\n");
  const review = await service.review({ sources: [{ path: source, split: "train", mapping: { format: "completions", prompt: "question", completion: "answer" } }], mode: "automatic", seed: 1, validPercent: 10, testPercent: 10, createMissingHoldouts: true, excludedRows: [] });
  assert.equal(review.issues.length, 0);
});
