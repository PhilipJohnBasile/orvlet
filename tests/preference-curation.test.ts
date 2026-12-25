import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preferenceDraftSchema, preferenceSourceJSONL, presetHyperparameters, type PreferenceDraft } from "../packages/shared/src/train-and-export/index.ts";
import { PreferenceCurationStore } from "../packages/desktop/src/main/training/preferenceCuration.ts";
import { DatasetPreparationService, readPreparedOrLegacyTrainingInput } from "../packages/desktop/src/main/training/datasetPreparation.ts";
const draft = (): PreferenceDraft => ({ name: "Human labels", reviewed: true, rights: { authority: "owned", reference: "Original authored examples", reviewer: "Local author" }, pairs: Array.from({ length: 20 }, (_, i) => ({ prompt: `Question ${i}`, chosen: `Reviewed answer ${i}`, rejected: `Rejected answer ${i}` })) });
async function fixture(t: test.TestContext) { const root = await mkdtemp(join(tmpdir(), "orvlet-curation-")); t.after(() => rm(root, { recursive: true, force: true })); return root; }

test("immutable snapshots persist exact reviewed labels, rights, export bytes and reload without mutating originals", async (t) => {
  const root = await fixture(t); const service = new DatasetPreparationService(root);
  const original = (await service.handle({ op: "savePreferencePairs", draft: draft() }))!.preferenceSnapshot!;
  const restarted = new DatasetPreparationService(root);
  assert.deepEqual((await restarted.handle({ op: "loadPreferencePairs", id: original.id }))!.preferenceSnapshot, original);
  assert.equal((await restarted.handle({ op: "listPreferencePairs" }))!.preferenceSnapshots![0]!.id, original.id);
  const exported = (await restarted.handle({ op: "exportPreferencePairs", id: original.id, sourceSHA256: original.sourceSHA256 }))!.preferenceExport!;
  assert.equal(exported.jsonl, preferenceSourceJSONL(draft()));
  assert.equal(JSON.parse(exported.jsonl.split("\n")[0]!)._orvlet_curation.rights.reviewer, "Local author");
  const edited = draft(); [edited.pairs[0]!.chosen, edited.pairs[0]!.rejected] = [edited.pairs[0]!.rejected, edited.pairs[0]!.chosen];
  const next = (await restarted.handle({ op: "savePreferencePairs", draft: edited }))!.preferenceSnapshot!;
  assert.notEqual(next.id, original.id); assert.notEqual(next.sourceSHA256, original.sourceSHA256);
  assert.equal(await readFile(join(root, "curations", original.id, "source.jsonl"), "utf8"), exported.jsonl);
});

test("empty, identical Unicode, missing license, unreviewed and oversized pairs refuse at validated contract", () => {
  for (const value of [{ ...draft(), reviewed: false }, { ...draft(), pairs: [{ prompt: " ", chosen: "a", rejected: "b" }] }, { ...draft(), pairs: [{ prompt: "q", chosen: "é ", rejected: "e\u0301" }] }, { ...draft(), rights: { ...draft().rights, authority: "licensed" } }, { ...draft(), pairs: Array.from({ length: 129 }, () => draft().pairs[0]!) }]) assert.equal(preferenceDraftSchema.safeParse(value).success, false);
  assert.equal(preferenceDraftSchema.safeParse({ ...draft(), rights: { ...draft().rights, authority: "licensed", license: "CC0-1.0" } }).success, true);
});

test("curated source uses existing deterministic preference mapping, independent holdouts and DPO method gate", async (t) => {
  const root = await fixture(t); const service = new DatasetPreparationService(root);
  const snapshot = (await service.handle({ op: "savePreferencePairs", draft: draft() }))!.preferenceSnapshot!;
  const review = (await service.handle({ op: "reviewPreferencePairs", id: snapshot.id, sourceSHA256: snapshot.sourceSHA256 }))!.assemblyReview!;
  assert.equal(review.ok, true); assert.equal(review.format, "preference"); assert.equal(review.sources[0]!.sha256, snapshot.sourceSHA256);
  assert.deepEqual(review.counts, { train: 16, valid: 2, test: 2 });
  const prepared = (await service.handle({ op: "prepareDatasetAssembly", reviewId: review.id }))!.preparedDataset!;
  const restarted = new DatasetPreparationService(root); const loaded = await restarted.load(prepared.id);
  const seen = new Set<string>();
  for (const split of ["train", "valid", "test"] as const) for (const line of loaded.contents[split].trim().split("\n")) {
    const pair = JSON.parse(line); assert.deepEqual(Object.keys(pair).sort(), ["chosen", "prompt", "rejected"]); assert.equal(seen.has(pair.prompt), false); seen.add(pair.prompt);
  }
  assert.equal(seen.size, 20);
  const request = { op: "startTraining" as const, model: "local-model", name: "curated", preparedDatasetId: prepared.id, hyperparameters: { ...presetHyperparameters("quick"), method: "dpo" as const, batchSize: 1 } };
  await readPreparedOrLegacyTrainingInput(restarted, request);
  await assert.rejects(readPreparedOrLegacyTrainingInput(restarted, { ...request, hyperparameters: { ...request.hyperparameters, method: "sft" } }), /DPO|preference/iu);
});

test("stale source hash, tampering, symlinks and undersized holdouts refuse", async (t) => {
  const root = await fixture(t); const service = new DatasetPreparationService(root);
  const snapshot = (await service.handle({ op: "savePreferencePairs", draft: draft() }))!.preferenceSnapshot!;
  await assert.rejects(service.handle({ op: "exportPreferencePairs", id: snapshot.id, sourceSHA256: "a".repeat(64) }), /changed/u);
  const reviewed = (await service.handle({ op: "reviewPreferencePairs", id: snapshot.id, sourceSHA256: snapshot.sourceSHA256 }))!.assemblyReview!;
  const path = join(root, "curations", snapshot.id, "source.jsonl"); await writeFile(path, preferenceSourceJSONL({ ...draft(), pairs: draft().pairs.slice(1) }));
  await assert.rejects(service.handle({ op: "loadPreferencePairs", id: snapshot.id }), /changed/u);
  await assert.rejects(service.handle({ op: "prepareDatasetAssembly", reviewId: reviewed.id }), /changed/u);
  await rm(path); const outside = join(root, "outside.jsonl"); await writeFile(outside, preferenceSourceJSONL(draft())); await symlink(outside, path);
  await assert.rejects(service.handle({ op: "loadPreferencePairs", id: snapshot.id }), /regular/u);
  const other = new DatasetPreparationService(join(root, "other")); const small = (await other.handle({ op: "savePreferencePairs", draft: { ...draft(), pairs: draft().pairs.slice(0, 1) } }))!.preferenceSnapshot!;
  const smallReview = (await other.handle({ op: "reviewPreferencePairs", id: small.id, sourceSHA256: small.sourceSHA256 }))!.assemblyReview!;
  assert.equal(smallReview.ok, false);
  await assert.rejects(other.handle({ op: "prepareDatasetAssembly", reviewId: smallReview.id }), /error-free/u);
  await assert.rejects(new PreferenceCurationStore(join(root, "curations")).load("../outside"));
});

test("public Main supervisor validates curation, persists without starting a trainer, and rejects changed manifests at preparation", async (t) => {
  const root = await fixture(t);
  const { createTrainingSupervisor } = await import("../packages/desktop/src/main/training/trainingSupervisor.ts");
  const supervisor = createTrainingSupervisor({ dataRoot: root, workerScript: join(root, "unused.py"), converterScript: undefined, engineExecutable: null, env: {}, logger: { info() {}, warn() {} }, models: async () => [], modelsDirectory: async () => join(root, "models"), networkEnv: async () => ({}), totalMemoryBytes: 1024 ** 3 });
  t.after(() => supervisor.dispose());
  assert.equal((await supervisor.handle({ op: "savePreferencePairs", draft: { ...draft(), reviewed: false } })).ok, false);
  const saved = await supervisor.handle({ op: "savePreferencePairs", draft: draft() }); assert.equal(saved.ok, true);
  const source = saved.preferenceSnapshot!;
  const review = await supervisor.handle({ op: "reviewPreferencePairs", id: source.id, sourceSHA256: source.sourceSHA256 }); assert.equal(review.assemblyReview?.ok, true);
  const path = join(root, "training", "prepared", "curations", source.id, "manifest.json");
  const body = JSON.parse(await readFile(path, "utf8")); body.draft.rights.reviewer = "Changed reviewer"; await writeFile(path, JSON.stringify(body));
  const refused = await supervisor.handle({ op: "prepareDatasetAssembly", reviewId: review.assemblyReview!.id }); assert.equal(refused.ok, false); assert.match(refused.error!, /changed/u);
  assert.deepEqual((await supervisor.handle({ op: "state" })).state!.jobs, []);
});

test("bounded exact-field JSONL import retains only pairs and never imports license or review authority", async () => {
  const { importPreferenceJSONL } = await import("../packages/shared/src/train-and-export/index.ts");
  assert.deepEqual(importPreferenceJSONL(preferenceSourceJSONL(draft())), draft().pairs);
  assert.deepEqual(importPreferenceJSONL(draft().pairs.map((pair) => JSON.stringify(pair)).join("\n")), draft().pairs);
  for (const input of ["", "{}", "{broken}", JSON.stringify({ ...draft().pairs[0], privateTranscript: true }), JSON.stringify({ prompt: "q", chosen: "yes", rejected: "yes" }), JSON.stringify({ prompt: " ", chosen: "yes", rejected: "no" }), JSON.stringify({ ...draft().pairs[0], _orvlet_curation: { rights: { authority: "licensed", reviewer: "other", reference: "elsewhere" }, reviewed: true } }), Array.from({ length: 129 }, () => JSON.stringify(draft().pairs[0])).join("\n"), " ".repeat(1024 * 1024 + 1)]) assert.throws(() => importPreferenceJSONL(input));
});

test("concurrent saves at capacity publish exactly one final snapshot without overwriting or exceeding100", async (t) => {
  const root = await fixture(t); const store = new PreferenceCurationStore(root);
  const small = { ...draft(), pairs: draft().pairs.slice(0, 1) };
  for (let i = 0; i < 99; i++) await store.save({ ...small, name: `Saved ${i}` });
  const attempts = await Promise.allSettled([store.save(small), store.save(small), store.save(small)]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((result) => result.status === "rejected").length, 2);
  assert.equal((await store.list()).length, 100);
  await assert.rejects(store.save(small), /100 snapshots/u);
  assert.equal((await new PreferenceCurationStore(root).list()).length, 100);
});
