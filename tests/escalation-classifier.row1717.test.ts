// Run with: pnpm exec tsx --test tests/escalation-classifier.row1717.test.ts
// Row 1717 (specs/escalation-classifier.md): features, the deterministic split, training on the
// training split only, the one-shot shadow evaluation against the current router, the frozen
// registration and the promotion gate, through the real file store and the CLI command.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import {
  ESCALATION_FEATURE_NAMES,
  escalationFeatureVector,
  escalationSplit,
  predictEscalation,
  trainEscalationClassifier,
  type RoutingDecisionRecord,
} from "../packages/shared/src/escalation-classifier.ts";
import { createEscalationStore } from "../packages/shared/src/escalation-classifier-node.ts";
import { classifyPredictiveRequest } from "../packages/shared/src/predictive-routing.ts";
import { runRoutingEscalationCommand } from "../apps/orvlet-cli/packages/cli/src/routing-escalation-command.ts";

const HARD = [
  "why does this only reproduce on arm64 under load, and never in debug builds?",
  "prove whether this retry scheme can livelock when both sides jitter with the same seed",
  "the consensus layer commits out of order once per 10k rounds, reconstruct the interleaving",
  "our worker wedges after six hours only under load; where is the race?",
  "derive the expected probes at load factor 0.9 and check the measurements",
  "is this unsafe impl Send sound if ctx_free must not overlap any other call?",
];
const EASY = [
  "rename BillingHandler to BillingController across the repo",
  "fix the typo in the readme",
  "bump the version to 2.3.0 and update the changelog heading",
  "format this json so I can read it",
  "hi, quick one: what timezone does ci run in?",
  "write a docstring for this two-line helper",
];

function decision(id: string, prompt: string, routerEscalated: boolean): RoutingDecisionRecord {
  const features = classifyPredictiveRequest({ prompt });
  return {
    version: 1,
    id,
    at: 1,
    featuresVersion: 1,
    features: escalationFeatureVector(prompt, features),
    taskModel: { providerId: "local", modelId: "fast" },
    routerModel: { providerId: "local", modelId: routerEscalated ? "deep" : "fast" },
    routerEscalated,
    manualOverride: false,
  };
}

function capture() {
  let text = "";
  const stream = new Writable({ write(chunk, _encoding, done) { text += String(chunk); done(); } });
  return { stream, text: () => text };
}

async function cli(dir: string, ...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = capture();
  const err = capture();
  const code = await runRoutingEscalationCommand({ argv, stdout: out.stream, stderr: err.stream, env: { ORVLET_DATA_BASE_DIR: dir }, now: () => 1_790_000_000_000 });
  return { code, out: out.text(), err: err.text() };
}

test("feature vectors are numbers only and the split is deterministic", () => {
  const vector = escalationFeatureVector("why does this race only under load?", classifyPredictiveRequest({ prompt: "why does this race only under load?" }));
  assert.equal(vector.length, ESCALATION_FEATURE_NAMES.length);
  assert.ok(vector.every((value) => Number.isFinite(value)));
  const registration = { seed: 7, holdoutFraction: 0.3 };
  const ids = Array.from({ length: 1_000 }, (_, index) => `sess_${index}`);
  const held = ids.filter((id) => escalationSplit(id, registration) === "holdout").length;
  assert.ok(held > 230 && held < 370, `about 30% held out, got ${held}`);
  assert.equal(escalationSplit("sess_1", registration), escalationSplit("sess_1", registration));
});

test("the ported logistic regression separates hard from easy prompts", () => {
  const examples = [...HARD.map((prompt) => ({ prompt, label: true })), ...EASY.map((prompt) => ({ prompt, label: false }))].map((item) => ({
    vector: escalationFeatureVector(item.prompt, classifyPredictiveRequest({ prompt: item.prompt })),
    label: item.label,
  }));
  const model = trainEscalationClassifier(examples);
  for (const example of examples) assert.equal(predictEscalation(model, example.vector) >= 0.5, example.label);
});

test("CLI: register before training, train on the training split, one shadow evaluation, promotion only when it beats the router", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-1717-"));
  try {
    const store = createEscalationStore(join(dir, ".orvlet", "routing", "escalation"));
    // The current router escalates on nothing (it always keeps the fast task model).
    let index = 0;
    for (let round = 0; round < 8; round += 1) {
      for (const prompt of HARD) {
        const record = decision(`sess_h${index++}`, `${prompt} (${round})`, false);
        await store.appendDecision(record);
        await store.appendLabel({ decisionId: record.id, needsEscalation: true, at: 2 });
      }
      for (const prompt of EASY) {
        const record = decision(`sess_e${index++}`, `${prompt} (${round})`, false);
        await store.appendDecision(record);
        await store.appendLabel({ decisionId: record.id, needsEscalation: false, at: 2 });
      }
    }
    assert.equal((await cli(dir, "routing", "escalation")).code, 2, "the light command gets argv after `routing escalation`");
    const early = await cli(dir, "train");
    assert.equal(early.code, 1);
    assert.match(early.err, /Register the evaluation rule before training/u);
    const registered = await cli(dir, "register", "--fp-weight", "1", "--fn-weight", "1", "--holdout", "0.3", "--seed", "11");
    assert.equal(registered.code, 0, registered.err);
    const trained = await cli(dir, "train");
    assert.equal(trained.code, 0, trained.err);
    const artifact = (await store.readArtifact())!;
    const registration = (await store.readRegistration())!;
    assert.ok(artifact.artifact.trainedOn.decisionIds.every((id) => escalationSplit(id, registration.registration) === "train"), "only the training split is used");
    // The rule is frozen once a classifier exists.
    const changed = await cli(dir, "register", "--fp-weight", "5");
    assert.equal(changed.code, 1);
    assert.match(changed.err, /cannot be changed/u);
    const promoteEarly = await cli(dir, "promote");
    assert.equal(promoteEarly.code, 1);
    assert.match(promoteEarly.err, /not been evaluated/u);
    const evaluated = await cli(dir, "evaluate");
    assert.equal(evaluated.code, 0, evaluated.err);
    const evaluation = (await store.readEvaluation())!.evaluation;
    assert.equal(evaluation.arm, "shadow");
    assert.ok(evaluation.holdoutExamples >= 10);
    assert.ok(evaluation.classifier.cost < evaluation.router.cost, JSON.stringify(evaluation));
    assert.equal(evaluation.router.tp, 0);
    const again = await cli(dir, "evaluate");
    assert.equal(again.code, 1);
    assert.match(again.err, /runs once per classifier/u);
    const afterResults = await cli(dir, "register", "--fp-weight", "5");
    assert.match(afterResults.err, /Results exist/u);
    const promoted = await cli(dir, "promote");
    assert.equal(promoted.code, 0, promoted.err);
    const runtime = await store.loadForRuntime();
    assert.equal(runtime?.promoted, true);
    const status = await cli(dir, "status", "--json");
    assert.equal(JSON.parse(status.out).promoted, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("promotion is refused when the classifier does not beat the current router", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-1717-refuse-"));
  try {
    const store = createEscalationStore(join(dir, ".orvlet", "routing", "escalation"));
    // A router that is already right every time cannot be beaten.
    let index = 0;
    for (let round = 0; round < 8; round += 1) {
      for (const prompt of HARD) {
        const record = decision(`sess_h${index++}`, `${prompt} (${round})`, true);
        await store.appendDecision(record);
        await store.appendLabel({ decisionId: record.id, needsEscalation: true, at: 2 });
      }
      for (const prompt of EASY) {
        const record = decision(`sess_e${index++}`, `${prompt} (${round})`, false);
        await store.appendDecision(record);
        await store.appendLabel({ decisionId: record.id, needsEscalation: false, at: 2 });
      }
    }
    assert.equal((await cli(dir, "register", "--seed", "11")).code, 0);
    assert.equal((await cli(dir, "train")).code, 0);
    assert.equal((await cli(dir, "evaluate")).code, 0);
    const refused = await cli(dir, "promote");
    assert.equal(refused.code, 1);
    assert.match(refused.err, /Promotion refused: The classifier's held-out cost \d+ is not lower than the current router's 0/u);
    assert.equal((await store.loadForRuntime())?.promoted, false, "it stays in the shadow arm");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
