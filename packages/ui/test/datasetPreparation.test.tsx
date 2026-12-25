import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult, DatasetAssemblyReview, PreparedDatasetView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainDatasetPreparation } from "../src/settings/model-library/TrainDatasetPreparation.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
async function click(label: string) { const button = [...document.querySelectorAll("button")].find((b) => b.textContent === label); assert.ok(button, label); await act(async () => button.click()); await flush(); }
const review: DatasetAssemblyReview = { id: "review-one", ok: false, sources: [], format: "text", counts: { train: 8, valid: 1, test: 1 }, excluded: 0, preview: [{ rowId: "0:1", split: "train", text: '{"text":"safe preview"}' }], problems: [], issues: [{ rowId: "0:11", source: 0, row: 11, message: "Invalid row", excluded: false }] };

test("rendered preparation maps selected files, requires fresh exclusion review, then hands off Main's prepared id", async () => {
  const requests: TrainingRequest[] = []; const selected: PreparedDatasetView[] = []; let invalidations = 0;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    if (request.op === "inspectDatasetSource") return { ok: true, sourceInspection: { path: request.path, format: "csv", sha256: "a".repeat(64), rows: 11, bytes: 100, columns: ["text"], preview: [{ row: 1, text: '{"text":"raw preview"}' }], errors: [] } };
    if (request.op === "reviewDatasetAssembly") return { ok: true, assemblyReview: request.plan.excludedRows.length ? { ...review, id: "review-two", ok: true, excluded: 1, issues: [{ ...review.issues[0]!, excluded: true }] } : review };
    if (request.op === "prepareDatasetAssembly") return { ok: true, preparedDataset: { id: "prepared-id", format: "text", manifestSHA256: "b".repeat(64), counts: review.counts } };
    throw new Error("Unexpected request");
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<PlatformProvider platform={{ selectFile: async () => "/fictional/data.csv" } as IPlatformService}><TrainDatasetPreparation call={call} disabled={false} onPrepared={(value) => selected.push(value)} onInvalidate={() => { invalidations++; }} /></PlatformProvider>));
    await click("Add source file…");
    assert.match(document.body.textContent!, /raw preview/u);
    await click("Review assembly");
    const first = requests.find((request) => request.op === "reviewDatasetAssembly");
    assert.ok(first?.op === "reviewDatasetAssembly");
    assert.deepEqual(first.plan.sources[0]?.mapping, { format: "text", text: "text" });
    assert.match(document.body.textContent!, /Invalid row/u);
    let prepare = [...document.querySelectorAll("button")].find((button) => button.textContent === "Prepare and use dataset")!;
    assert.equal(prepare.disabled, true);
    const exclusion = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => exclusion.click()); await flush();
    assert.match(document.body.textContent!, /Review required/u);
    await click("Review assembly");
    const reviews = requests.filter((request) => request.op === "reviewDatasetAssembly");
    assert.equal(reviews[1]!.previousReviewId, "review-one");
    assert.deepEqual(reviews[1]!.plan.excludedRows, ["0:11"]);
    prepare = [...document.querySelectorAll("button")].find((button) => button.textContent === "Prepare and use dataset")!;
    assert.equal(prepare.disabled, false);
    await click("Prepare and use dataset");
    assert.deepEqual(requests.at(-1), { op: "prepareDatasetAssembly", reviewId: "review-two" });
    assert.equal(selected[0]?.id, "prepared-id");
    assert.ok(invalidations >= 4);
    await click("Remove");
    assert.equal(document.querySelector('[data-testid="dataset-assembly-review"]'), null);
  } finally { await act(async () => root.unmount()); }
});

test("a changed catalog handoff invalidates the prior review and a failed local inspection stays unapproved", async () => {
  const requests: TrainingRequest[] = [];
  const consumed: string[] = [];
  let invalidations = 0;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    if (request.op === "inspectDatasetSource") {
      if (request.path === "/catalog/second.csv") throw new Error("The completed download changed before local review.");
      return { ok: true, sourceInspection: { path: request.path, format: "csv", sha256: "a".repeat(64), rows: 10, bytes: 100, columns: ["text"], preview: [], errors: [] } };
    }
    if (request.op === "reviewDatasetAssembly") return { ok: true, assemblyReview: { ...review, id: "catalog-review", ok: true, issues: [] } };
    throw new Error("Unexpected request");
  };
  const root = createRoot(document.getElementById("root")!);
  const render = (initialSourcePath: string) => <PlatformProvider platform={{ selectFile: async () => undefined } as IPlatformService}><TrainDatasetPreparation call={call} disabled={false} initialSourcePath={initialSourcePath} onSourceConsumed={(path) => consumed.push(path)} onPrepared={() => {}} onInvalidate={() => { invalidations++; }} /></PlatformProvider>;
  try {
    await act(async () => root.render(render("/catalog/first.csv")));
    await flush();
    assert.match(document.body.textContent!, /\/catalog\/first.csv/u);
    await click("Review assembly");
    assert.ok(document.querySelector('[data-testid="dataset-assembly-review"]'));

    await act(async () => root.render(render("/catalog/second.csv")));
    await flush();
    assert.equal(document.querySelector('[data-testid="dataset-assembly-review"]'), null, "changing the selected artifact clears the old review");
    assert.equal([...document.querySelectorAll("button")].some((button) => button.textContent === "Prepare and use dataset"), false);
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /changed before local review/u);
    assert.deepEqual(requests.filter((request) => request.op === "inspectDatasetSource").map((request) => request.op === "inspectDatasetSource" ? request.path : ""), ["/catalog/first.csv", "/catalog/second.csv"]);
    assert.deepEqual(consumed, ["/catalog/first.csv", "/catalog/second.csv"]);
    assert.ok(invalidations >= 3);
    assert.equal(requests.some((request) => request.op === "prepareDatasetAssembly"), false, "failed local inspection never prepares or approves data");
  } finally { await act(async () => root.unmount()); }
});

test("a slower obsolete catalog inspection cannot enter the preparation plan after a newer path is supplied", async () => {
  const requests: string[] = [];
  let resolveSlow: ((result: TrainingResult) => void) | undefined;
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    if (request.op === "inspectDatasetSource") {
      requests.push(request.path);
      if (request.path === "/catalog/slow.csv") return new Promise((resolve) => { resolveSlow = resolve; });
      return { ok: true, sourceInspection: { path: request.path, format: "csv", sha256: "a".repeat(64), rows: 1, bytes: 20, columns: ["text"], preview: [], errors: [] } };
    }
    throw new Error("Unexpected request");
  };
  const root = createRoot(document.getElementById("root")!);
  const render = (initialSourcePath: string) => <PlatformProvider platform={{ selectFile: async () => undefined } as IPlatformService}><TrainDatasetPreparation call={call} disabled={false} initialSourcePath={initialSourcePath} onPrepared={() => {}} onInvalidate={() => {}} /></PlatformProvider>;
  try {
    await act(async () => root.render(render("/catalog/slow.csv")));
    await flush();
    assert.deepEqual(requests, ["/catalog/slow.csv"]);
    await act(async () => root.render(render("/catalog/current.csv")));
    resolveSlow?.({ ok: true, sourceInspection: { path: "/catalog/slow.csv", format: "csv", sha256: "a".repeat(64), rows: 1, bytes: 20, columns: ["text"], preview: [], errors: [] } });
    await flush();
    assert.deepEqual(requests, ["/catalog/slow.csv", "/catalog/current.csv"]);
    assert.match(document.body.textContent!, /\/catalog\/current\.csv/u);
    assert.doesNotMatch(document.body.textContent!, /\/catalog\/slow\.csv/u);
  } finally { await act(async () => root.unmount()); }
});
