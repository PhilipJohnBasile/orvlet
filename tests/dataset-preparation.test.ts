import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assembleDataset, mapDatasetRow, normalizedTrainingInput, type DatasetAssemblyPlan, presetHyperparameters } from "../packages/shared/src/train-and-export/index.ts";
import { decodeDatasetSource, decodeDelimited, readBoundedDatasetFile } from "../packages/desktop/src/main/training/datasetDecode.ts";
import { DatasetPreparationService, writePreparedTrainingSplit, readPreparedOrLegacyTrainingInput, writeTrainingInputOrCleanup } from "../packages/desktop/src/main/training/datasetPreparation.ts";
const planFor = (paths: string[]): DatasetAssemblyPlan => ({ sources: paths.map((path) => ({ path, split: "train", mapping: { format: "completions", prompt: "question", completion: "answer" } })), mode: "automatic", seed: 42, validPercent: 10, testPercent: 10, createMissingHoldouts: true, excludedRows: [] });
const example = (index: number) => ({ question: `Question ${index}`, answer: `Answer ${index}` });
async function fixture(t: test.TestContext) { const root = await mkdtemp(join(tmpdir(), "orvlet-preparation-")); t.after(() => rm(root, { recursive: true, force: true })); return { root, service: new DatasetPreparationService(join(root, "prepared")) }; }

test("actual Snappy, gzip and ZSTD Parquet decode with columns and bounded previews", async () => {
  for (const codec of ["snappy", "gzip", "zstd"]) {
    const decoded = await decodeDatasetSource(resolve(`tests/fixtures/datasets/mapping-${codec}.parquet`));
    assert.equal(decoded.rows.length, 3); assert.deepEqual(decoded.inspection.columns, ["question", "answer"]);
    assert.equal(decoded.rows[1]!.value!.question, "B\nmultiline");
    assert.equal(decoded.rows[2]!.value!.question, "C café");
    assert.equal(decoded.inspection.sha256.length, 64);
  }
});

test("CSV/TSV quoting, JSON and JSONL use real decoding and preserve invalid row identity", async (t) => {
  const { root } = await fixture(t);
  const values = example(1);
  const files = { "a.csv": '\uFEFFquestion,answer\r\n"Q, one","quoted ""answer"""\r\n"Q\ntwo",two\r\n', "a.tsv": 'question\tanswer\n"Q\tthree"\tanswer\n', "a.json": JSON.stringify([values]), "a.jsonl": `${JSON.stringify(values)}\n{broken\n${JSON.stringify(example(2))}\n` };
  for (const [name, content] of Object.entries(files)) { const path = join(root, name); await writeFile(path, content); const decoded = await decodeDatasetSource(path); assert.equal(decoded.inspection.columns[0], "question"); if (name.endsWith("jsonl")) { assert.equal(decoded.rows[1]!.error, "Not valid JSON."); assert.equal(decoded.rows[2]!.row, 3); } }
  assert.equal(decodeDelimited('a,b\n"1,2","x""y"\n', ",")[0]!.value!.b, 'x"y');
  assert.throws(() => decodeDelimited('a,a\n1,2', ","), /unique/u);
  assert.throws(() => decodeDelimited('a,b\n"bad', ","), /Unclosed/u);
  assert.throws(() => decodeDelimited('a,b\n"bad"x,y', ","), /Malformed/u);
  const oversized = join(root, "large.json"); await writeFile(oversized, "12345"); await assert.rejects(readBoundedDatasetFile(oversized, 4), /limit/u);
  await assert.rejects(readBoundedDatasetFile(root), /regular/u);
});

test("all mappings validate without coercion, context and preference semantics are retained", () => {
  assert.deepEqual(mapDatasetRow({ body: "text" }, { format: "text", text: "body" }), { text: "text" });
  assert.deepEqual(mapDatasetRow({ q: "q", a: "a", c: "context" }, { format: "completions", prompt: "q", completion: "a", context: "c" }), { prompt: "context\n\nq", completion: "a" });
  const preference = { format: "preference", prompt: "q", chosen: "good", rejected: "bad" } as const;
  assert.equal(mapDatasetRow({ q: "q", good: "yes", bad: "no" }, preference).chosen, "yes");
  assert.throws(() => mapDatasetRow({ q: "q", good: "yes", bad: "yes" }, preference), /differ/u);
  const mapped = mapDatasetRow({ chat: JSON.stringify([{ role: "user", content: "Q" }, { role: "assistant", content: "A" }]), context: "system", tools: "[]" }, { format: "chat", messages: "chat", context: "context", tools: "tools" });
  assert.equal((mapped.messages as unknown[]).length, 3);
  assert.throws(() => mapDatasetRow({ q: 123, a: "a" }, { format: "completions", prompt: "q", completion: "a" }), /text/u);
  assert.equal(normalizedTrainingInput({ prompt: " \uFF31uestion \n ONE ", completion: "A" }), normalizedTrainingInput({ prompt: "question one", completion: "different" }));
});

test("automatic assignment groups normalized inputs and preserves independent deterministic holdouts", () => {
  const plan = planFor(["/a.json"]);
  const rows = Array.from({ length: 30 }, (_, i) => ({ row: i + 1, value: example(i % 10) }));
  const first = assembleDataset(plan, [rows]);
  assert.deepEqual(first, assembleDataset(plan, [rows]));
  assert.equal(first.problems.length, 0);
  for (const row of first.rows) assert.equal(new Set(first.rows.filter((r) => r.input === row.input).map((r) => r.split)).size, 1);
  assert.deepEqual(first.counts, { train: 24, valid: 3, test: 3 });
  assert.ok(assembleDataset(plan, [rows.slice(0, 2)]).problems.length);
});

test("assigned source splits report answer-independent leakage and do not move explicit holdouts", () => {
  const plan = { ...planFor(["/train.json", "/valid.json", "/test.json"]), mode: "assigned" as const };
  plan.sources[1]!.split = "valid"; plan.sources[2]!.split = "test";
  const rows = [[{ row: 1, value: example(1) }], [{ row: 1, value: { question: " QUESTION   1 ", answer: "other answer" } }], [{ row: 1, value: example(2) }]];
  const result = assembleDataset(plan, rows);
  assert.equal(result.issues.length, 2); assert.deepEqual(result.counts, { train: 1, valid: 1, test: 1 });
  assert.equal(result.rows[1]!.split, "valid");
});

test("reviewed exclusions, stale receipts, persistence, split copies and tamper refusal", async (t) => {
  const { root, service } = await fixture(t);
  const source = join(root, "source.jsonl");
  const content = [...Array.from({ length: 20 }, (_, i) => JSON.stringify(example(i))), "broken"].join("\n");
  await writeFile(source, content);
  const plan = planFor([source]);
  const review = await service.review(plan);
  assert.equal(review.ok, false); assert.equal(review.issues[0]!.rowId, "0:21");
  await assert.rejects(service.prepare(review.id), /error-free/u);
  const exclusions = { ...plan, excludedRows: ["0:21"] };
  await assert.rejects(service.review(exclusions), /fresh review/u);
  await assert.rejects(service.review({ ...plan, excludedRows: ["0:1"] }, review.id), /shown as issues/u);
  const clean = await service.review(exclusions, review.id);
  assert.equal(clean.ok, true); assert.equal(clean.excluded, 1);
  await writeFile(source, content + "\n");
  await assert.rejects(service.prepare(clean.id), /changed since review/u);
  await writeFile(source, content);
  const prepared = await service.prepare(clean.id);
  assert.deepEqual(await service.prepare(clean.id), prepared, "repeating an accepted review returns the same verified snapshot");
  const restarted = new DatasetPreparationService(join(root, "prepared"));
  const loaded = await restarted.load(prepared.id);
  assert.deepEqual(loaded.manifest.plan.excludedRows, ["0:21"]);
  await writePreparedTrainingSplit(join(root, "job-data"), loaded);
  for (const split of ["train", "valid", "test"] as const) assert.equal(await readFile(join(root, "job-data", `${split}.jsonl`), "utf8"), loaded.contents[split]);
  assert.ok(await readFile(join(root, "job-data", "dataset-manifest.json"), "utf8"));
  await writeFile(join(root, "prepared", prepared.id, "test.jsonl"), '{"prompt":"tamper","completion":"x"}\n');
  await assert.rejects(restarted.load(prepared.id), /changed or is invalid/u);
});

test("missing holdouts are created only by policy and symlink artifacts are refused", async (t) => {
  const { root, service } = await fixture(t);
  const source = join(root, "data.json"); await writeFile(source, JSON.stringify(Array.from({ length: 10 }, (_, i) => example(i))));
  const plan = { ...planFor([source]), mode: "assigned" as const, createMissingHoldouts: false };
  assert.equal((await service.review(plan)).ok, false);
  const review = await service.review({ ...plan, createMissingHoldouts: true }); assert.equal(review.ok, true);
  const prepared = await service.prepare(review.id);
  const folder = join(root, "prepared", prepared.id); await rm(join(folder, "valid.jsonl")); await symlink(source, join(folder, "valid.jsonl"));
  await assert.rejects(service.load(prepared.id), /symbolic links/u);
  await assert.rejects(service.load("../../source"));
});

test("leakage exclusions require review and cannot be reused for changed mappings or sources", async (t) => {
  const { root, service } = await fixture(t);
  const paths = ["train", "valid", "test"].map((split) => join(root, `${split}.json`));
  const data = [[example(1), example(2)], [{ ...example(1), question: " QUESTION  1 ", answer: "different" }, example(3)], [example(4)]];
  for (let i = 0; i < paths.length; i++) await writeFile(paths[i]!, JSON.stringify(data[i]));
  const plan = { ...planFor(paths), mode: "assigned" as const, createMissingHoldouts: false };
  plan.sources[1]!.split = "valid"; plan.sources[2]!.split = "test";
  const review = await service.review(plan); assert.equal(review.ok, false); assert.equal(review.issues.length, 2);
  const accepted = { ...plan, excludedRows: ["1:1"] };
  const clean = await service.review(accepted, review.id); assert.equal(clean.ok, true);
  assert.deepEqual(clean.counts, { train: 2, valid: 1, test: 1 });
  await assert.rejects(service.review({ ...accepted, seed: 99 }, review.id), /fresh review/u);
  await writeFile(paths[1]!, JSON.stringify([example(7), example(8)]));
  await assert.rejects(service.review(accepted, clean.id), /fresh review/u);
});

test("malformed encodings, oversized rows, unknown files and overlapping operations fail closed", async (t) => {
  const { root, service } = await fixture(t);
  const badUtf8 = join(root, "bad.json"); await writeFile(badUtf8, Buffer.from([0xff])); await assert.rejects(decodeDatasetSource(badUtf8));
  const badParquet = join(root, "bad.parquet"); await writeFile(badParquet, Buffer.from("not parquet")); await assert.rejects(decodeDatasetSource(badParquet));
  const unknown = join(root, "data.bin"); await writeFile(unknown, "[]"); await assert.rejects(decodeDatasetSource(unknown), /Choose CSV/u);
  const large = join(root, "large.json"); await writeFile(large, JSON.stringify([{ text: "x".repeat(1024 * 1024 + 1) }])); await assert.rejects(decodeDatasetSource(large), /1 MiB/u);
  const source = join(root, "safe.json"); await writeFile(source, JSON.stringify(Array.from({ length: 10 }, (_, i) => example(i))));
  const first = service.review(planFor([source]));
  await assert.rejects(service.inspect(source), /Another dataset/u);
  const reviewed = await first;
  const prepared = await service.prepare(reviewed.id);
  const manifestPath = join(root, "prepared", prepared.id, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")); manifest.plan.seed++;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(service.load(prepared.id), /checksum mismatch/u);
});

test("mapped preference CSV is prepared and admitted only as DPO with usable validation batches", async (t) => {
  const { root, service } = await fixture(t);
  const source = join(root, "pairs.csv");
  const content = "instruction,preferred,other\n" + Array.from({ length: 10 }, (_, i) => `Question ${i},Good ${i},Bad ${i}`).join("\n");
  await writeFile(source, content);
  const plan: DatasetAssemblyPlan = { ...planFor([source]), sources: [{ path: source, split: "train", mapping: { format: "preference", prompt: "instruction", chosen: "preferred", rejected: "other" } }] };
  const reviewed = await service.review(plan); assert.equal(reviewed.ok, true);
  const prepared = await service.prepare(reviewed.id);
  const request = { op: "startTraining" as const, model: "local/base", name: "preference", preparedDatasetId: prepared.id, hyperparameters: { ...presetHyperparameters("quick"), batchSize: 1, method: "dpo" as const } };
  const input = await readPreparedOrLegacyTrainingInput(service, request);
  const result = await input.write(join(root, "job")); assert.deepEqual(result, { train: 8, valid: 1 });
  const first = JSON.parse((await readFile(join(root, "job", "train.jsonl"), "utf8")).split("\n")[0]!);
  assert.ok(first.prompt && first.chosen && first.rejected);
  await assert.rejects(readPreparedOrLegacyTrainingInput(service, { ...request, hyperparameters: { ...request.hyperparameters, method: "sft" } }), /Preference/u);
  await assert.rejects(readPreparedOrLegacyTrainingInput(service, { ...request, hyperparameters: { ...request.hyperparameters, batchSize: 4 } }), /full batch/u);
  assert.equal(await readFile(source, "utf8"), content);
});

test("prepared completion handoff returns its validated format from one snapshot load", async (t) => {
  const { root, service } = await fixture(t);
  const source = join(root, "completions.json");
  await writeFile(source, JSON.stringify(Array.from({ length: 10 }, (_, i) => example(i))));
  const reviewed = await service.review(planFor([source]));
  assert.equal(reviewed.ok, true);
  const prepared = await service.prepare(reviewed.id);

  let loadCalls = 0;
  const load = service.load.bind(service);
  service.load = async (id) => {
    loadCalls += 1;
    return load(id);
  };
  const input = await readPreparedOrLegacyTrainingInput(service, {
    op: "startTraining",
    model: "local/base",
    name: "completion GRPO",
    preparedDatasetId: prepared.id,
    hyperparameters: { ...presetHyperparameters("quick"), batchSize: 1, method: "grpo" },
  });

  assert.equal(input.format, "completions");
  assert.equal(loadCalls, 1, "the helper reads and validates the prepared snapshot once, then returns its manifest format");
});

test("a failed new-job split write rolls back only the new data directory", async (t) => {
  const { root } = await fixture(t);
  const existing = join(root, "existing.jsonl"); await writeFile(existing, "user data");
  const directory = join(root, "new-job-data");
  let rollbacks = 0;
  const input = { write: async (path: string) => { const { mkdir } = await import("node:fs/promises"); await mkdir(path); await writeFile(join(path, "train.jsonl"), "partial"); throw new Error("fixture write failure"); } };
  await assert.rejects(writeTrainingInputOrCleanup(input as never, directory, () => { rollbacks++; }), /fixture write failure/u);
  assert.equal(rollbacks, 1); await assert.rejects(readFile(join(directory, "train.jsonl")), { code: "ENOENT" });
  assert.equal(await readFile(existing, "utf8"), "user data");
});

test("Parquet int64 metadata remains typed while unrelated text columns can train", async () => {
  const decoded = await decodeDatasetSource(resolve("tests/fixtures/datasets/mapping-int64.parquet"));
  const row = decoded.rows[0]!.value!;
  assert.notEqual(typeof row.id, "string");
  assert.deepEqual(mapDatasetRow(row, { format: "completions", prompt: "question", completion: "answer" }), { prompt: "Question A", completion: "A" });
  assert.throws(() => mapDatasetRow(row, { format: "text", text: "id" }), /text/u);
});
