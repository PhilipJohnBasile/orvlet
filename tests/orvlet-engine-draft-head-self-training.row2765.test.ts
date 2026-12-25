// Run with: pnpm exec tsx --test tests/orvlet-engine-draft-head-self-training.row2765.test.ts
// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): settings opt-out, protocol schemas,
// stopped-engine Reset/Remove artifact isolation (base model weights untouched), and Host↔Main bridge.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineDraftHeadResetSchema,
  orvletEngineOptionsSchema,
  orvletEngineStatusSchema,
  type HostOrvletEngineRequest,
} from "../packages/shared/src/orvlet-engine.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";

const noopLogger = { info: () => {}, warn: () => {} };

test("draft-head self-training defaults on with explicit opt-out in settings and engine options", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.orvletEngineDraftHeadSelfTraining, true);
  assert.equal(appSettingsSchema.parse({ orvletEngineDraftHeadSelfTraining: false }).orvletEngineDraftHeadSelfTraining, false);
  assert.equal(appSettingsSchema.parse({ orvletEngineDraftHeadSelfTraining: "invalid" }).orvletEngineDraftHeadSelfTraining, true);

  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDraftHeadSelfTraining: false }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDraftHeadSelfTraining: true }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDraftHeadSelfTraining: "off" }).success, false);

  const optsDefault = buildOrvletEngineOptions({}, "/data", "/home/u");
  assert.equal(optsDefault.draftHeadSelfTraining, true);
  assert.equal(orvletEngineOptionsSchema.safeParse(optsDefault).success, true);

  const optsOptOut = buildOrvletEngineOptions({ orvletEngineDraftHeadSelfTraining: false }, "/data", "/home/u");
  assert.equal(optsOptOut.draftHeadSelfTraining, false);
  assert.equal(orvletEngineOptionsSchema.safeParse(optsOptOut).success, true);
});

test("engine status and Host↔Main reset schemas accept Row 2765 telemetry and results", () => {
  const status = orvletEngineStatusSchema.parse({
    state: "ready",
    memory: {
      budgetBytes: 1024,
      availableBytes: 512,
      reservedBytes: 256,
      mlxActiveBytes: 128,
      mlxCacheBytes: 64,
      mlxPeakBytes: 256,
      physicalBytes: 4096,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 4,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
    draftHeadSelfTraining: {
      enabled: true,
      state: "idle",
      modelId: "qwen3-4b",
      checkpointIdentity: "mlx:/models/qwen3-4b@sha",
      supported: true,
      corpusSamples: 12,
      corpusTokens: 1840,
      corpusDiskBytes: 8192,
      roundsCompleted: 3,
      baselineAcceptance: 0.12,
      shippedAcceptance: 0.44,
      acceptanceDelta: 0.32,
      lastRoundAcceptance: 0.44,
      activeDraftHead: true,
      verificationMode: "batched",
      liveProposed: 120,
      liveAccepted: 54,
      storedCheckpoints: 1,
      storedDiskBytes: 65536,
    },
  });
  assert.equal(status.draftHeadSelfTraining?.activeDraftHead, true);
  assert.equal(status.draftHeadSelfTraining?.acceptanceDelta, 0.32);

  const req = hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request",
    requestId: "11111111-1111-4111-8111-111111111111",
    operation: "resetDraftHeadSelfTraining",
    model: "qwen3-4b",
  });
  assert.equal(req.operation, "resetDraftHeadSelfTraining");

  const reset = orvletEngineDraftHeadResetSchema.parse({ removedArtifacts: 1, clearedSamples: 12 });
  const res = hostOrvletEngineResultSchema.parse({
    type: "orvlet-engine-result",
    requestId: req.requestId,
    ok: true,
    state: { process: "stopped", generation: 0 },
    draftHeadReset: reset,
  });
  assert.equal(res.draftHeadReset?.removedArtifacts, 1);
});

test("stopped-engine reset clears learned draft-head artifacts through Host bridge without starting engine or touching base weights", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row2765-sup-"));
  try {
    const stateDir = join(root, "engine");
    const modelsDir = join(root, "models");
    const baseModelWeights = join(modelsDir, "qwen3-4b", "model.safetensors");
    await mkdir(join(modelsDir, "qwen3-4b"), { recursive: true });
    await writeFile(baseModelWeights, "BASE-WEIGHTS-INTACT");

    const ckptA = join(stateDir, "draft-heads", "aaaa1111");
    const ckptB = join(stateDir, "draft-heads", "bbbb2222");
    await mkdir(ckptA, { recursive: true });
    await mkdir(ckptB, { recursive: true });
    await writeFile(join(ckptA, "manifest.json"), JSON.stringify({ modelId: "qwen3-4b", checkpointIdentity: "id-a" }));
    await writeFile(join(ckptA, "corpus.json"), JSON.stringify({ samples: [{ tokens: [1, 2, 3], replyStart: 1 }, { tokens: [4, 5, 6], replyStart: 1 }] }));
    await writeFile(join(ckptA, "head.safetensors"), "HEAD-A");
    await writeFile(join(ckptB, "manifest.json"), JSON.stringify({ modelId: "qwen3-8b", checkpointIdentity: "id-b" }));
    await writeFile(join(ckptB, "corpus.json"), JSON.stringify({ samples: [{ tokens: [7, 8, 9], replyStart: 1 }] }));
    await writeFile(join(ckptB, "head.safetensors"), "HEAD-B");

    let startCalled = false;
    const supervisor = createOrvletEngineSupervisor({
      executablePath: null,
      env: {},
      logger: noopLogger,
      artifactRegistry: join(root, "artifacts"),
      engineOptions: () => buildOrvletEngineOptions({}, root, root),
      startProcess: async () => {
        startCalled = true;
        throw new Error("should not start engine on reset");
      },
    });

    const bridge = createOrvletEngineMainBridge({
      postToMain: (message: HostOrvletEngineRequest) => {
        void answerOrvletEngineRequest(supervisor, message).then((reply) => {
          bridge.handleResult({ type: "orvlet-engine-result", requestId: message.requestId, ...reply });
        });
      },
    });
    const ops = createOrvletEngineSettingsOperations(bridge);

    // Targeted reset removes only qwen3-4b and leaves qwen3-8b intact.
    const targeted = await ops.resetOrvletEngineDraftHeadSelfTraining("qwen3-4b");
    assert.equal(startCalled, false, "reset must never start a stopped engine");
    assert.equal(targeted.state.process, "stopped");
    assert.equal(targeted.reset.removedArtifacts, 1);
    assert.equal(targeted.reset.clearedSamples, 2);
    await assert.rejects(() => stat(ckptA));
    await stat(join(ckptB, "head.safetensors"));

    // Global reset removes remaining checkpoints.
    const all = await ops.resetOrvletEngineDraftHeadSelfTraining();
    assert.equal(all.reset.removedArtifacts, 1);
    assert.equal(all.reset.clearedSamples, 1);
    await assert.rejects(() => stat(ckptB));

    // Base model weights are untouched.
    assert.equal(await readFile(baseModelWeights, "utf8"), "BASE-WEIGHTS-INTACT");
    bridge.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
