import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest } from "@orvlet/shared";
import type { ExternalTrainingJob, ExternalTrainingProfile, ExternalTrainingReview, ExternalTrainingView } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainExternalJobsRow1562 } from "../src/settings/model-library/TrainExternalJobsRow1562.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

const document = testDom.window.document;
const flush = async () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
  await flush();
}
async function fill(element: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}

test("External training panel gates Submit on the exact reviewed file, host, budget and approval", async () => {
  const requests: TrainingRequest[] = [];
  const profileId = "6afcb4ac-850a-4527-81c4-3acbd8960a44";
  const reviewId = "c5f64113-7929-49f4-a99d-69c2817953df";
  const jobId = "d334276d-c33f-463b-97a5-34dc65ba7f0d";
  let profile: ExternalTrainingProfile | undefined;
  let hasCredential = false;
  let review: ExternalTrainingReview | undefined;
  let job: ExternalTrainingJob | undefined;
  const view = (): ExternalTrainingView => ({
    profiles: profile ? [{ profile, host: "api.provider.example", hasCredential }] : [],
    jobs: job ? [job] : [],
    reviews: review && !job ? [review] : [],
    credentialStorageAvailable: true,
  });
  const call: TrainCall = async (request) => {
    requests.push(request);
    switch (request.op) {
      case "saveExternalTrainingProfile":
        profile = { ...request.profile, id: profileId, createdAt: 1, updatedAt: 1 };
        return { ok: true, externalTraining: view() };
      case "saveExternalTrainingCredential":
        hasCredential = true;
        return { ok: true, externalTraining: view(), externalTrainingMessage: "Credential saved with OS credential storage." };
      case "reviewExternalTrainingUpload":
        review = { id: reviewId, profileId, host: "api.provider.example", baseURL: "https://api.provider.example/v1", datasetPath: request.datasetPath, fileName: "train.jsonl", bytes: 4000, sha256: "a".repeat(64), records: 20, estimatedTokens: 1000, retention: "The provider keeps this file until you delete it with the provider.", createdAt: 1 };
        return { ok: true, externalTraining: view() };
      case "submitExternalTrainingJob":
        job = {
          id: jobId, profileId, profileLabel: "Provider", host: "api.provider.example", flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 8,
          artifactPolicy: { kind: "provider-only" }, reviewId, baseModel: request.baseModel, epochs: request.epochs, budgetUSD: request.budgetUSD, estimatedCostUSD: 0.008,
          upload: { fileName: "train.jsonl", bytes: 4000, sha256: "a".repeat(64), records: 20, providerFileId: "file-1" }, providerJobId: "ftjob-1", providerStatus: "queued",
          state: "queued", artifact: { kind: "none" }, events: [{ at: 1, kind: "created", message: "The provider created job ftjob-1." }], createdAt: 1, updatedAt: 1,
        };
        return { ok: true, externalTraining: view() };
      case "cancelExternalTrainingJob":
        job = { ...job!, state: "cancelled", stopReason: "user-cancelled" };
        return { ok: true, externalTraining: view() };
      default:
        return { ok: true, externalTraining: view() };
    }
  };
  const platform = { selectFile: async () => "/data/train.jsonl" } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const input = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim().startsWith(text));
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainExternalJobsRow1562 call={call} disabled={false} /></PlatformProvider>));
    await flush();
    assert.deepEqual(requests.map((item) => item.op), ["listExternalTraining"], "opening the panel only lists local state");
    assert.equal(button("Save provider profile")?.disabled, true);

    await fill(input("Provider profile name"), "Provider");
    await fill(input("Provider base URL"), "https://api.provider.example/v1");
    await fill(input("Declared price per 1M training tokens (USD)"), "8");
    await click(button("Save provider profile")!);
    await click(document.querySelector('[role="radio"]')!);
    await fill(input("Provider API key"), "sk-test-1234567890");
    await click(button("Save credential")!);
    assert.equal((input("Provider API key")).value, "", "the secret field is cleared after saving");
    await click(document.querySelector('[data-testid="external-training-review"]')!);
    assert.ok(document.querySelector('[data-testid="external-training-approval"]'));
    assert.match(document.body.textContent ?? "", /api\.provider\.example/u);
    assert.match(document.body.textContent ?? "", /keeps this file/u);

    const submit = () => document.querySelector<HTMLButtonElement>('[data-testid="external-training-submit"]')!;
    assert.equal(submit().disabled, true);
    await fill(input("Provider base model"), "base-model-1");
    await fill(input("Budget ceiling (USD)"), "5");
    await fill(input("Type the destination host to approve"), "api.provider.example");
    assert.equal(submit().disabled, true, "approval checkbox is still required");
    await click(input("Approve upload"));
    assert.equal(submit().disabled, false);
    await fill(input("Budget ceiling (USD)"), "0.000001");
    assert.equal(submit().disabled, true, "an estimate above the ceiling blocks submit");
    await fill(input("Budget ceiling (USD)"), "5");
    assert.equal(requests.some((item) => item.op === "submitExternalTrainingJob"), false, "nothing is submitted before the click");
    await click(submit());
    const sent = requests.find((item) => item.op === "submitExternalTrainingJob");
    assert.ok(sent && sent.op === "submitExternalTrainingJob" && sent.approveUpload === true && sent.uploadSHA256 === "a".repeat(64));
    assert.match(document.body.textContent ?? "", /Queued at provider/u);
    await click(button("Cancel job")!);
    assert.match(document.body.textContent ?? "", /Cancelled/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("A retained artifact is admitted to the Library only after the user declares the base model, shape and approval", async () => {
  const requests: TrainingRequest[] = [];
  const profileId = "6afcb4ac-850a-4527-81c4-3acbd8960a44";
  const jobId = "d334276d-c33f-463b-97a5-34dc65ba7f0d";
  let job: ExternalTrainingJob = {
    id: jobId, profileId, profileLabel: "Provider", host: "api.provider.example", flavor: "openai-fine-tuning", pricePer1MTrainingTokensUSD: 8,
    artifactPolicy: { kind: "adapter-download", pathTemplate: "/export/{jobId}", maxBytes: 1000 }, reviewId: "c5f64113-7929-49f4-a99d-69c2817953df", baseModel: "b", epochs: 1, budgetUSD: 5, estimatedCostUSD: 0.008,
    upload: { fileName: "train.jsonl", bytes: 4000, sha256: "a".repeat(64), records: 20, providerFileId: "file-1" }, providerJobId: "ftjob-1", providerStatus: "succeeded",
    state: "succeeded", artifact: { kind: "retained", path: "/x/adapter.safetensors", sha256: "b".repeat(64), bytes: 100, tensorCount: 2, sourceHost: "api.provider.example", retrievedAt: 1 },
    events: [], createdAt: 1, updatedAt: 1,
  };
  const call: TrainCall = async (request) => {
    requests.push(request);
    if (request.op === "admitExternalTrainingArtifact") job = { ...job, admittedAdapterId: request.adapterId };
    return { ok: true, externalTraining: { profiles: [], jobs: [job], reviews: [], credentialStorageAvailable: true } };
  };
  const platform = {} as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const input = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim().startsWith(text));
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainExternalJobsRow1562 call={call} disabled={false} /></PlatformProvider>));
    await flush();
    await click(button("Add to adapter Library")!);
    assert.equal(button("Admit to Library")?.disabled, true);
    await fill(input("Adapter ID"), "from-provider");
    await fill(input("Adapter name"), "From provider");
    await fill(input("Base model catalog ID"), "mlx-community/base");
    assert.equal(button("Admit to Library")?.disabled, true, "approval is still required");
    await click(document.querySelector<HTMLInputElement>('[data-testid="admit-artifact"] input[type="checkbox"]')!);
    assert.equal(button("Admit to Library")?.disabled, false);
    assert.equal(requests.some((item) => item.op === "admitExternalTrainingArtifact"), false);
    await click(button("Admit to Library")!);
    const sent = requests.find((item) => item.op === "admitExternalTrainingArtifact");
    assert.ok(sent && sent.op === "admitExternalTrainingArtifact" && sent.adapterId === "from-provider" && sent.rank === 8 && sent.numLayers === -1 && sent.approveAdmission === true);
    assert.match(document.body.textContent ?? "", /In the adapter Library as/u);
  } finally {
    await act(async () => root.unmount());
  }
});
