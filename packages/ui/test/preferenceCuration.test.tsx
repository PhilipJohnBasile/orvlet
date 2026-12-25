import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult, PreferenceDraft, PreferenceSnapshot } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainPreferenceCuration } from "../src/settings/model-library/TrainPreferenceCuration.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const button = (label: string) => { const value = [...document.querySelectorAll("button")].find((b) => b.textContent === label); assert.ok(value, label); return value; };
async function click(label: string) { await act(async () => button(label).click()); await flush(); }
async function field(label: string, value: string) {
  const element = document.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
  assert.ok(element, label);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value); element.dispatchEvent(new testDom.window.Event("input", { bubbles: true })); });
}
async function populate() {
  for (const [label, value] of [["Preference dataset name", "Human labels"], ["Preference reference", "Original material"], ["Preference reviewer", "Author"], ["Pair 1 prompt", "<script>inert</script>"], ["Pair 1 chosen", "yes"], ["Pair 1 rejected", "no"]]) await field(label!, value!);
}
async function acknowledge() { await act(async () => (document.querySelector('input[type="checkbox"]') as HTMLInputElement).click()); }
const snapshot = (draft: PreferenceDraft): PreferenceSnapshot => ({ version: 1, id: "a34f45ae-cad9-4f4f-b825-bcd34ff4a72d", createdAt: 1, draft, sourceSHA256: "a".repeat(64), manifestSHA256: "b".repeat(64) });

test("rendered authoring requires review, invalidates inversion, saves exact human choice, exports explicitly and reloads unacknowledged", async () => {
  const requests: TrainingRequest[] = []; let saved: PreferenceSnapshot | undefined; const exports: unknown[] = []; const selected: unknown[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    if (request.op === "savePreferencePairs") { saved = snapshot(request.draft); return { ok: true, preferenceSnapshot: saved }; }
    if (request.op === "loadPreferencePairs") return { ok: true, preferenceSnapshot: saved };
    if (request.op === "listPreferencePairs") return { ok: true, preferenceSnapshots: [{ id: saved!.id, name: saved!.draft.name, createdAt: 1, pairs: 1, sourceSHA256: saved!.sourceSHA256 }] };
    if (request.op === "exportPreferencePairs") return { ok: true, preferenceExport: { name: "pairs.jsonl", jsonl: "verified bytes\n", sourceSHA256: saved!.sourceSHA256 } };
    if (request.op === "reviewPreferencePairs") return { ok: true, assemblyReview: { id: "review", ok: true, sources: [], format: "preference", counts: { train: 8, valid: 1, test: 1 }, excluded: 0, preview: [], problems: [], issues: [] } };
    if (request.op === "prepareDatasetAssembly") return { ok: true, preparedDataset: { id: "prepared", format: "preference", manifestSHA256: "c".repeat(64), counts: { train: 8, valid: 1, test: 1 } } };
    throw new Error("Unexpected operation");
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<PlatformProvider platform={{ saveFile: async (value: unknown) => { exports.push(value); } } as unknown as IPlatformService}><TrainPreferenceCuration call={call} disabled={false} onInvalidate={() => {}} onPrepared={(value) => selected.push(value)} /></PlatformProvider>));
    assert.equal(button("Save immutable preference snapshot").disabled, true);
    await click("Preview exact pairs"); assert.ok(document.querySelector('[role="alert"]')); assert.equal(requests.length, 0);
    await populate(); await click("Preview exact pairs"); assert.equal(document.querySelectorAll("script").length, 0);
    await acknowledge(); assert.equal(button("Save immutable preference snapshot").disabled, false);
    await click("Swap chosen and rejected for pair 1"); assert.equal(button("Save immutable preference snapshot").disabled, true); assert.equal(document.querySelector('[data-testid="preference-preview"]'), null);
    await click("Preview exact pairs"); await acknowledge(); await click("Save immutable preference snapshot");
    assert.equal(saved!.draft.pairs[0]!.chosen, "no"); assert.equal(saved!.draft.reviewed, true); assert.equal(exports.length, 0); assert.equal(selected.length, 0);
    await click("Export saved preference JSONL…"); assert.equal(exports.length, 1);
    await click("Review preference splits for DPO"); await click("Prepare preference dataset for this job"); assert.equal(selected.length, 1);
    await click("Reload saved preference snapshots"); await click("Load Human labels");
    assert.equal(button("Save immutable preference snapshot").disabled, true); assert.equal(button("Review preference splits for DPO").disabled, true);
    assert.equal(requests.filter((r) => r.op === "savePreferencePairs").length, 1);
  } finally { await act(async () => root.unmount()); }
});

test("unmounted pending preparation cannot select a dataset", async () => {
  let resolvePrepare: (value: TrainingResult) => void = () => {}; let selected = 0;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    if (request.op === "savePreferencePairs") return { ok: true, preferenceSnapshot: snapshot(request.draft) };
    if (request.op === "reviewPreferencePairs") return { ok: true, assemblyReview: { id: "review", ok: true, sources: [], format: "preference", counts: { train: 8, valid: 1, test: 1 }, excluded: 0, preview: [], problems: [], issues: [] } };
    if (request.op === "prepareDatasetAssembly") return new Promise((resolve) => { resolvePrepare = resolve; });
    throw new Error("Unexpected operation");
  };
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><TrainPreferenceCuration call={call} disabled={false} onInvalidate={() => {}} onPrepared={() => { selected++; }} /></PlatformProvider>));
  await populate(); await click("Preview exact pairs"); await acknowledge(); await click("Save immutable preference snapshot"); await click("Review preference splits for DPO");
  await click("Prepare preference dataset for this job"); await act(async () => root.unmount());
  resolvePrepare({ ok: true, preparedDataset: { id: "stale", format: "preference", manifestSHA256: "c".repeat(64), counts: { train: 8, valid: 1, test: 1 } } }); await flush(); assert.equal(selected, 0);
});

// Cross-boundary acceptance uses the actual Main filesystem owner behind the renderer's platform call.
test("real renderer authoring saves, restarts, reloads and prepares the exact persisted DPO source", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatasetPreparationService } = await import("../../../packages/desktop/src/main/training/datasetPreparation.js");
  const { trainingRequestSchema } = await import("@orvlet/shared/train-and-export");
  const directory = await mkdtemp(join(tmpdir(), "orvlet-rendered-curation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let service = new DatasetPreparationService(directory);
  let operation: Promise<TrainingResult> | undefined;
  const call = (request: TrainingRequest) => {
    operation = service.handle(trainingRequestSchema.parse(request)).then((result) => {
      assert.ok(result);
      return result;
    });
    return operation;
  };
  async function clickAndWaitForHost(label: string) {
    operation = undefined;
    await act(async () => {
      button(label).click();
      assert.ok(operation, label);
      await operation;
    });
  }
  const selected: { id: string }[] = [];
  let root = createRoot(document.getElementById("root")!);
  const render = () => root.render(<PlatformProvider platform={{} as IPlatformService}><TrainPreferenceCuration call={call} disabled={false} onInvalidate={() => {}} onPrepared={(value) => selected.push(value)} /></PlatformProvider>);
  try {
    await act(async () => render()); await populate();
    for (let i = 2; i <= 20; i++) {
      await click("Add preference pair");
      await field(`Pair ${i} prompt`, `Human question ${i}`); await field(`Pair ${i} chosen`, `Chosen ${i}`); await field(`Pair ${i} rejected`, `Rejected ${i}`);
    }
    await click("Preview exact pairs"); await acknowledge(); await clickAndWaitForHost("Save immutable preference snapshot");
    const before = (await service.handle({ op: "listPreferencePairs" }))!.preferenceSnapshots![0]!;
    await act(async () => root.unmount()); service = new DatasetPreparationService(directory);
    root = createRoot(document.getElementById("root")!); await act(async () => render());
    await clickAndWaitForHost("Reload saved preference snapshots"); await clickAndWaitForHost("Load Human labels");
    assert.equal(button("Review preference splits for DPO").disabled, true);
    await click("Preview exact pairs"); await acknowledge(); await clickAndWaitForHost("Review preference splits for DPO");
    assert.match(document.querySelector('[data-testid="preference-splits"]')!.textContent!, /16 training · 2 validation · 2 independent test/u);
    await clickAndWaitForHost("Prepare preference dataset for this job");
    assert.equal(selected.length, 1);
    const prepared = await service.load(selected[0]!.id);
    assert.equal(prepared.manifest.sources[0]!.sha256, before.sourceSHA256); assert.equal(prepared.manifest.format, "preference");
    assert.equal((await service.handle({ op: "listPreferencePairs" }))!.preferenceSnapshots!.length, 1);
  } finally { await act(async () => root.unmount()); }
});

test("explicit JSONL import replaces20pairs, preserves human rights and requires fresh review without partial invalid imports", async () => {
  const requests: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => { requests.push(request); assert.equal(request.op, "savePreferencePairs"); return request.op === "savePreferencePairs" ? { ok: true, preferenceSnapshot: snapshot(request.draft) } : { ok: false }; };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><TrainPreferenceCuration call={call} disabled={false} onInvalidate={() => {}} onPrepared={() => {}} /></PlatformProvider>));
    await populate(); await click("Preview exact pairs"); await acknowledge();
    const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ prompt: `Imported ${i}`, chosen: `Chosen ${i}`, rejected: `Rejected ${i}`, _orvlet_curation: { rights: { authority: "licensed", reviewer: "Imported reviewer", reference: "Imported source", license: "CC0-1.0" }, reviewed: true } })).join("\n");
    await field("Preference JSONL import", lines); await click("Import JSONL into draft");
    assert.equal(button("Save immutable preference snapshot").disabled, true); assert.equal(document.querySelector('[data-testid="preference-preview"]'), null); assert.equal(requests.length, 0);
    assert.equal((document.querySelector('[aria-label="Preference reviewer"]') as HTMLInputElement).value, "Author");
    assert.equal((document.querySelector('[aria-label="Pair 20 prompt"]') as HTMLTextAreaElement).value, "Imported 19");
    await field("Preference JSONL import", lines + '\n{"prompt":"invalid"}'); await click("Import JSONL into draft");
    assert.ok(document.querySelector('[role="alert"]')); assert.equal(document.querySelector('[aria-label="Pair 21 prompt"]'), null);
    await click("Preview exact pairs"); await acknowledge(); await click("Save immutable preference snapshot");
    const saved = requests[0]; assert.ok(saved?.op === "savePreferencePairs"); assert.equal(saved.draft.pairs.length, 20); assert.equal(saved.draft.rights.authority, "owned"); assert.equal(saved.draft.rights.reviewer, "Author");
  } finally { await act(async () => root.unmount()); }
});
