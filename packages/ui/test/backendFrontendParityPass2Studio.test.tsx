import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ExternalTrainingView, IPlatformService, ModelEvaluationRecord, PreflightRecord, TrainingRequest, TrainingStateView } from "@orvlet/shared";
import { assessRetraining, dataRefreshDue, type DriftDecisionRecord } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainAddonCard } from "../src/settings/model-library/TrainAddonCard.js";
import { TrainBundleRegistry } from "../src/settings/model-library/TrainBundleRegistry.js";
import { TrainExternalJobsRow1562 } from "../src/settings/model-library/TrainExternalJobsRow1562.js";
import { TrainStudioPreflight } from "../src/settings/model-library/TrainStudioPreflightRow2807.js";
import { TrainRegistryEvaluation } from "../src/settings/model-library/TrainRegistryEvaluation.js";
import { TrainLocalRetrainPanel } from "../src/settings/model-library/TrainLocalRetrainPanel.js";
import type { RegistryExperimentRow } from "../src/settings/model-library/modelLabLifecycleModel.js";
import type { TrainCall } from "../src/settings/model-library/trainCall.js";
import { useAction } from "../src/settings/model-library/trainShared.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

const body = () => document.body.textContent ?? "";
function button(name: string | RegExp, scope: ParentNode = document) {
  const found = [...scope.querySelectorAll("button")].find((item) => {
    const caption = item.textContent?.trim() ?? "";
    return typeof name === "string" ? caption === name : name.test(caption);
  });
  assert.ok(found, `Missing button: ${name}`);
  return found;
}
const click = (name: string | RegExp, scope?: ParentNode) => act(async () => button(name, scope).click());
const setInput = (element: HTMLInputElement, text: string) => {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(element, text);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};
async function mount(t: { after: (cleanup: () => Promise<void>) => void }, render: ReactNode, platform: Partial<IPlatformService> = {}) {
  const root = createRoot(document.getElementById("root")!);
  t.after(() => act(async () => {
    useConfirmDialogStore.getState().settleConfirmation(false);
    root.unmount();
  }));
  await act(async () => root.render(<PlatformProvider platform={platform as IPlatformService}>{render}</PlatformProvider>));
}

test("profile removal is confirmed, sends the selected ID, and keeps the selection on a Main refusal", async (t) => {
  const calls: TrainingRequest[] = [];
  const initial: ExternalTrainingView = {
    profiles: [{
      host: "provider.example.test",
      hasCredential: true,
      profile: {
        id: "78073ef5-88bf-40e0-b631-aa62eb4709e7",
        label: "Training account",
        baseURL: "https://provider.example.test/v1",
        flavor: "openai-fine-tuning",
        pricePer1MTrainingTokensUSD: 1,
        artifact: { kind: "provider-only" },
        createdAt: 1,
        updatedAt: 1,
      },
    }],
    reviews: [],
    jobs: [],
    credentialStorageAvailable: true,
  };
  let refused = true;
  const call: TrainCall = async (request) => {
    calls.push(request);
    if (request.op === "listExternalTraining") return { ok: true, externalTraining: initial };
    assert.deepEqual(request, { op: "removeExternalTrainingProfile", id: initial.profiles[0]!.profile.id });
    return refused
      ? { ok: false, error: "The profile has a job that is not finished." }
      : { ok: true, externalTraining: { ...initial, profiles: [] } };
  };
  await mount(t, <TrainExternalJobsRow1562 call={call} disabled={false} />);
  await click(/Training account/u);
  await click("Remove profile…");
  assert.match(useConfirmDialogStore.getState().pendingRequest?.description ?? "", /provider\.example\.test/u);
  assert.equal(calls.length, 1);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
  assert.equal(calls.length, 1);
  await click("Remove profile…");
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.match(body(), /The profile has a job that is not finished/u);
  assert.equal(document.querySelector('[role="radio"]')?.getAttribute("aria-checked"), "true");
  refused = false;
  await click("Remove profile…");
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.match(body(), /Provider profile removed/u);
  assert.match(body(), /No provider profiles saved/u);
});

test("past checks reopen the selected model's saved record and acknowledge only a committed decision", async (t) => {
  const calls: TrainingRequest[] = [];
  const saved: PreflightRecord = {
    id: "78073ef5-88bf-40e0-b631-aa62eb4709e7",
    at: 1,
    model: "orvlet/test",
    rows: 2,
    evaluationSetSHA256: "a".repeat(64),
    target: 0.9,
    arms: [
      { id: "base", score: 0.5, correct: 1, total: 2, seconds: 1, repairs: 0 },
      { id: "canon", score: 1, correct: 2, total: 2, seconds: 1, repairs: 0 },
    ],
    advice: "enough-without-training",
    sentence: "The saved canon reached the target.",
    skipped: [],
    plan: { predictedPeakBytes: 1024, predictedStepSeconds: 1, predictedTotalSeconds: 5, throughputBasis: "test" },
  };
  let refused = true;
  const call: TrainCall = async (request) => {
    calls.push(request);
    if (request.op === "listPreflights") {
      return { ok: true, preflights: [saved, { ...saved, id: "other", model: "orvlet/other", rows: 7 }] };
    }
    assert.deepEqual(request, { op: "recordPreflightDecision", id: saved.id, decision: "dont-train" });
    return refused ? { ok: false, error: "Decision refused." } : { ok: true, preflights: [{ ...saved, decision: "dont-train" }] };
  };
  await mount(t, <TrainStudioPreflight call={call} model={saved.model} source={undefined} hyperparameters={undefined} disabled />);
  assert.equal(calls.length, 0);
  await click("Past checks");
  assert.doesNotMatch(body(), /7 prompts/u);
  await click(/2 prompts/u);
  assert.match(body(), /The saved canon reached the target/u);
  await click("Don't train");
  assert.match(body(), /Decision refused/u);
  assert.doesNotMatch(body(), /Recorded/u);
  refused = false;
  await click("Don't train");
  assert.match(body(), /Recorded: not training/u);
});

test("bundle registry browsing distinguishes cancellation, empty indexes and failures", async (t) => {
  const calls: TrainingRequest[] = [];
  let picked: string | null = null;
  const call: TrainCall = async (request) => {
    calls.push(request);
    assert.equal(request.op, "listRegistry");
    if (request.path === "/unreadable") return { ok: false, error: "Could not read the index." };
    if (request.path === "/empty") return { ok: true, registryEntries: [] };
    return { ok: true, registryEntries: [{
      name: "Test adapter", kind: "adapter", bundle: "bundles/test.orvlet-model",
      signerFingerprint: "b".repeat(64), files: 3, bytes: 512, publishedAt: 1,
    }] };
  };
  await mount(t, <TrainBundleRegistry call={call} disabled={false} />, { selectDirectory: async () => picked });
  await click("Browse registry…");
  assert.equal(calls.length, 0);
  picked = "/selected-registry";
  await click("Browse registry…");
  assert.deepEqual(calls, [{ op: "listRegistry", path: "/selected-registry" }]);
  assert.match(body(), /Test adapter/u);
  assert.match(body(), /bundles\/test\.orvlet-model/u);
  picked = "/empty";
  await click("Browse registry…");
  assert.match(body(), /No bundles are listed/u);
  picked = "/unreadable";
  await click("Browse registry…");
  assert.match(body(), /Could not read the index/u);
  assert.doesNotMatch(body(), /No bundles are listed/u);
});

test("Python compatibility probes the selected executable without changing the saved interpreter", async (t) => {
  const calls: TrainingRequest[] = [];
  const path = "/test/venv/bin/python3";
  const state: TrainingStateView = {
    addon: { managed: false, managedPath: "/test/managed", python: "/test/active/bin/python" },
    jobs: [], adapters: [], converterAvailable: false, engineAvailable: false, modelsDirectory: "/test/models",
  };
  const call: TrainCall = async (request) => {
    calls.push(request);
    return { ok: true, assessment: {
      python: "3.13.1", executable: path,
      training: { ok: true }, ggufConversion: { ok: false, reason: "Missing torch" }, packages: {},
    } };
  };
  await mount(t, <TrainAddonCard state={state} call={call} />, { selectFile: async () => path });
  await click("Check Python compatibility…");
  assert.deepEqual(calls, [{ op: "probePython", path }]);
  assert.match(body(), /Checked Python 3\.13\.1/u);
  assert.match(body(), /Missing torch/u);
  assert.match(document.querySelector('[data-testid="train-addon-python"]')?.textContent ?? "", /\/test\/active\/bin\/python/u);
});

test("registry evaluation sends an explicit set and displays the committed Main measurement", async (t) => {
  const calls: TrainingRequest[] = [];
  const committed: ModelEvaluationRecord = {
    format: "orvlet.model-evaluation", version: 1,
    id: "78073ef5-88bf-40e0-b631-aa62eb4709e7", artifactId: "exact-adapter", lineId: "orvlet/base",
    evaluationSetSHA256: "c".repeat(64), evaluationSetVersion: "held-out-v2",
    metricName: "heldout-mean-token-loss", metricDirection: "lower",
    metric: { status: "measured", value: 0.25 }, numericSamples: [0.25], evaluatedAt: 1, provenance: "main-measured",
  };
  let fail = true;
  function Fixture() {
    const action = useAction();
    const [lastEvaluation, setLastEvaluation] = React.useState<ModelEvaluationRecord>();
    const call: TrainCall = async (request) => {
      calls.push(request);
      if (fail) throw new Error("Evaluation set changed.");
      setLastEvaluation(committed);
      return { ok: true, modelEvaluation: committed };
    };
    return (
      <>
        <TrainRegistryEvaluation adapterId={committed.artifactId} lineId={committed.lineId} lastEvaluation={lastEvaluation} action={action} available call={call} />
        {action.error ? <p role="alert">{action.error}</p> : null}
        {action.note ? <p role="status">{action.note}</p> : null}
      </>
    );
  }
  await mount(t, <Fixture />, { selectFile: async () => "/private/held-out.jsonl" });
  await click("Evaluate on a held-out set…");
  assert.equal(button("Run evaluation").disabled, true);
  await click("Choose JSONL file…");
  assert.equal(button("Run evaluation").disabled, true);
  const input = document.querySelector<HTMLInputElement>("form input")!;
  await act(async () => setInput(input, "held-out-v2"));
  await click("Run evaluation");
  assert.match(body(), /Evaluation set changed/u);
  assert.doesNotMatch(body(), /0\.2500/u);
  fail = false;
  await click("Run evaluation");
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ({
    op: "evaluateAdapterOnSet",
    adapterId: "exact-adapter",
    lineId: "orvlet/base",
    evaluationSetPath: "/private/held-out.jsonl",
    evaluationSetVersion: "held-out-v2",
  })));
  assert.match(body(), /Held-out mean token loss 0\.2500/u);
  assert.match(body(), /Held-out evaluation saved/u);
});

test("local retraining binds confirmed plan inputs and sends only the plan ID to the Main promotion gate", async (t) => {
  const policy = { maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "Reviewed refresh", maxComputeSeconds: 600 };
  const original = Array.from({ length: 100 }, (_, index) => index / 10);
  const decision: DriftDecisionRecord = {
    format: "orvlet.drift-decision", version: 1, id: "78073ef5-88bf-40e0-b631-aa62eb4709e7", assessedAt: 1, policy,
    assessment: assessRetraining({ policy, baselineSamples: original, currentSamples: original.map((x) => x + 5), baselineMetric: 1, currentMetric: 2, metricDirection: "lower" }),
    dataRefresh: dataRefreshDue({ policy, lastRefreshAt: null, now: 1 }),
  };
  const datasetSHA256 = "d".repeat(64);
  const evaluationSetSHA256 = "e".repeat(64);
  const evaluation: ModelEvaluationRecord = {
    format: "orvlet.model-evaluation", version: 1,
    id: "78073ef5-88bf-40e0-b631-aa62eb4709e8", artifactId: "incumbent", lineId: "orvlet/base",
    evaluationSetSHA256, evaluationSetVersion: "eval-v2",
    metricName: "heldout-mean-token-loss", metricDirection: "lower",
    metric: { status: "measured", value: 0.25 }, numericSamples: [0.25], evaluatedAt: 1, provenance: "main-measured",
  };
  const active: RegistryExperimentRow[] = [{
    name: "Incumbent", metricSource: "adapter record validation loss",
    experiment: {
      artifactId: "incumbent", lineId: "orvlet/base", jobId: "old-job", datasetSHA256: "a".repeat(64),
      baseModel: "orvlet/base", recipe: "sft", seed: 1, evaluationSetSHA256: "a".repeat(64),
      metricName: "validation-loss", metricDirection: "lower", metric: { status: "measured", value: 1 },
      cost: { elapsedSeconds: { status: "missing", reason: "test" }, peakMemoryBytes: { status: "missing", reason: "test" } },
      outputSamples: [], createdAt: 1,
    },
  }];
  const initialState: TrainingStateView = {
    addon: { managed: false, managedPath: "/test/managed" },
    jobs: [], adapters: [], converterAvailable: false, engineAvailable: false, modelsDirectory: "/test/models",
    lifecycle: {
      stageRecords: [{ artifactId: "incumbent", stage: "active", at: 1, reason: "Fixture" }],
      driftDecisions: [decision], evaluationRecords: [evaluation], classicalArtifacts: [],
    },
  };
  const calls: TrainingRequest[] = [];
  function Fixture() {
    const action = useAction();
    const [state, setState] = React.useState(initialState);
    const call: TrainCall = async (request) => {
      calls.push(request);
      if (request.op === "validateDataset") {
        return { ok: true, validation: { ok: true, format: "completions", sha256: datasetSHA256, examples: 20, errors: [], errorCount: 0, preview: [], characters: 100, estimatedTokens: 25, longestEstimatedTokens: 4 } };
      }
      if (request.op === "recordExternalRetrainPlan") {
        const { plan } = request;
        const next: TrainingStateView = {
          ...initialState,
          adapters: [{ record: { id: plan.candidateArtifactId, name: "New candidate" }, sizeBytes: 1, path: "/test/adapter" } as TrainingStateView["adapters"][number]],
          lifecycle: {
            ...initialState.lifecycle!,
            retrainPlans: [plan],
            evaluationRecords: [{ ...evaluation, evaluatedAt: plan.createdAt }, { ...evaluation, evaluatedAt: plan.createdAt, artifactId: plan.candidateArtifactId }],
          },
        };
        setState(next);
        return { ok: true, state: next };
      }
      assert.equal(request.op, "completeExternalRetrainPlan");
      return { ok: true, retrainCompletion: { status: "incumbent-kept", reason: "The incumbent remains active.", evaluations: [] } };
    };
    return (
      <>
        <TrainLocalRetrainPanel state={state} active={active} call={call} action={action} />
        {action.error ? <p role="alert">{action.error}</p> : null}
        {action.note ? <p role="status">{action.note}</p> : null}
      </>
    );
  }
  await mount(t, <Fixture />, { selectFile: async () => "/test/new.jsonl" });
  const selects = document.querySelectorAll<HTMLSelectElement>("select");
  await act(async () => {
    selects[0]!.value = decision.id;
    selects[0]!.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    selects[1]!.value = "incumbent";
    selects[1]!.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
  await click("Choose refreshed dataset…");
  await act(async () => setInput(document.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!, "601"));
  assert.equal(button("Record plan…").disabled, true);
  await act(async () => setInput(document.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!, "600"));
  await click("Record plan…");
  assert.equal(calls.length, 1);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  const recorded = calls[1];
  assert.equal(recorded?.op, "recordExternalRetrainPlan");
  assert.equal(recorded.plan.datasetSHA256, datasetSHA256);
  assert.equal(recorded.plan.evaluationSetSHA256, evaluationSetSHA256);
  assert.equal(recorded.plan.incumbentArtifactId, "incumbent");
  assert.equal(recorded.plan.candidateJobId, recorded.plan.candidateArtifactId);
  await click("Complete plan…");
  assert.equal(calls.length, 2);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.deepEqual(calls[2], { op: "completeExternalRetrainPlan", planId: recorded.plan.id });
  assert.match(body(), /The incumbent remains active/u);
});
