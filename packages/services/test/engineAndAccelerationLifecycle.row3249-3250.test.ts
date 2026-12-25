import { TEST_ACCELERATION_CATALOG as ACCELERATION_COMPONENT_CATALOG } from "../../../tests/fixtures/acceleration-component-catalog-fixture.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateAccelerationCompatibility,
  type AccelerationComponentsStatus,
} from "@orvlet/shared/acceleration-components";
import { MANAGED_ENGINE_RECIPES, type ManagedEnginesStatus } from "@orvlet/shared/managed-engine-installs";
import {
  createAccelerationComponentService,
  type AccelerationComponentPort,
} from "../src/model-provider/accelerationComponentService.js";
import { resolveActiveInferenceRoute } from "../src/model-provider/inferenceEngineLifecycleService.js";

test("resolveActiveInferenceRoute resolves bundled Orvlet Engine and installed managed engines honestly", () => {
  const llama = MANAGED_ENGINE_RECIPES[0]!;
  const baseStatus: ManagedEnginesStatus = {
    activeEngine: "orvlet-engine",
    engines: [
      {
        engine: "llama.cpp",
        name: "llama.cpp",
        description: llama.description,
        sourceUrl: llama.sourceUrl,
        revisions: llama.revisions,
        needsModel: true,
        server: { state: "stopped", baseUrl: "http://127.0.0.1:8080" },
      },
    ],
  };

  const bundledStopped = resolveActiveInferenceRoute(baseStatus, { process: "stopped", generation: 1 });
  assert.equal(bundledStopped.target, "orvlet-engine");
  assert.equal(bundledStopped.ready, false);

  const bundledRunning = resolveActiveInferenceRoute(baseStatus, {
    process: "running",
    port: 18080,
    version: "2026.11.18",
    generation: 2,
  });
  assert.equal(bundledRunning.ready, true);
  assert.equal(bundledRunning.baseUrl, "http://127.0.0.1:18080");

  const managedMissing = resolveActiveInferenceRoute({ ...baseStatus, activeEngine: "llama.cpp" });
  assert.equal(managedMissing.ready, false);
  assert.match(managedMissing.reason, /not installed/u);

  const managedRunning = resolveActiveInferenceRoute({
    ...baseStatus,
    activeEngine: "llama.cpp",
    engines: [
      {
        ...baseStatus.engines[0]!,
        current: {
          revision: llama.revisions[0]!.commit,
          tag: llama.revisions[0]!.tag,
          recipeVersion: 2,
          installPath: "/tmp/llama",
          executablePath: "/tmp/llama/bin/llama-server",
          executableSha256: "a".repeat(64),
          sourceUrl: llama.sourceUrl,
          builtAt: new Date().toISOString(),
          buildDevices: ["MTL0: Apple M4 Max"],
        },
        server: { state: "running", baseUrl: "http://127.0.0.1:8080", pid: 1234 },
      },
    ],
  });
  assert.equal(managedRunning.target, "llama.cpp");
  assert.equal(managedRunning.ready, true);
  assert.equal(managedRunning.baseUrl, "http://127.0.0.1:8080");
  assert.equal(managedRunning.version, llama.revisions[0]!.tag);
});

test("createAccelerationComponentService fails closed without a port and validates/enriches lifecycle calls", async () => {
  const unavailable = createAccelerationComponentService();
  await assert.rejects(() => unavailable.getStatus(), /desktop app/u);

  const calls: string[] = [];
  const dflash2 = ACCELERATION_COMPONENT_CATALOG.find((c) => c.id === "dflash2")!;
  const makeStatus = (): AccelerationComponentsStatus => ({
    updatedAt: new Date().toISOString(),
    components: ACCELERATION_COMPONENT_CATALOG.map((entry) => ({
      id: entry.id,
      name: entry.name,
      familyLabel: entry.familyLabel,
      description: entry.description,
      storage: entry.storage,
      selectionField: entry.selectionField,
      sourceUrl: entry.sourceUrl,
      channel: "stable",
      companionTerms: entry.companionTerms,
      selectionAvailable: true,
      consentAccepted: !entry.companionTerms.requiresConsent,
      releases: entry.releases,
      selected: false,
      compatibility: evaluateAccelerationCompatibility(entry, {
        platform: "darwin",
        arch: "arm64",
        installedModels: [],
      }),
      health: {
        componentId: entry.id,
        state: entry.storage === "standalone" ? "not-installed" : "built-in",
        checkedAt: new Date().toISOString(),
        detail: "Fixture status",
      },
    })),
  });

  const port: AccelerationComponentPort = {
    getStatus: async () => {
      calls.push("getStatus");
      return makeStatus();
    },
    recordConsent: async (req) => {
      calls.push(`consent:${req.componentId}:${req.accepted}`);
      return makeStatus();
    },
    setChannel: async (req) => {
      calls.push(`channel:${req.componentId}:${req.channel}`);
      return makeStatus();
    },
    preview: async (req) => {
      calls.push(`preview:${req.componentId}`);
      return {
        componentId: dflash2.id,
        name: dflash2.name,
        kind: "install",
        channel: "stable",
        release: dflash2.releases[0]!,
        sourceUrl: dflash2.sourceUrl,
        installPath: "/tmp/dflash2",
        diskEstimateBytes: dflash2.releases[0]!.sizeBytes,
        companionTerms: dflash2.companionTerms,
        selectionAvailable: true,
      consentAccepted: true,
        blockers: [],
        notes: [],
      };
    },
    install: async (req) => {
      calls.push(`install:${req.componentId}`);
      return makeStatus();
    },
    select: async (req) => {
      calls.push(`select:${req.componentId}:${req.selected}`);
      return makeStatus();
    },
    rollback: async (req) => {
      calls.push(`rollback:${req.componentId}`);
      return makeStatus();
    },
    remove: async (req) => {
      calls.push(`remove:${req.componentId}`);
      return makeStatus();
    },
    inspectHealth: async (req) => {
      calls.push(`health:${req.componentId}`);
      return {
        componentId: req.componentId,
        state: "healthy",
        checkedAt: new Date().toISOString(),
        sha256Verified: true,
        detail: "OK",
      };
    },
  };

  const service = createAccelerationComponentService(port);
  const initial = await service.getStatus();
  const enriched = service.enrichWithModels(initial, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "mlx-community/Qwen3-8B-4bit", format: "mlx", kind: "chat", mtp: true }],
    loadedModelId: "mlx-community/Qwen3-8B-4bit",
  });
  const dflashStatus = enriched.components.find((c) => c.id === "dflash2")!;
  assert.equal(dflashStatus.compatibility.state, "requires-target-model");
  assert.match(dflashStatus.compatibility.badgeLabel, /Exact pair unverified/u);

  await service.recordConsent({
    componentId: "dflash2",
    acceptanceKey: dflash2.companionTerms.acceptanceKey,
    accepted: true,
  });
  await service.setChannel({ componentId: "dflash2", channel: "preview" });
  await service.preview({ componentId: "dflash2" });
  await service.install({ componentId: "dflash2" });
  await service.select({ componentId: "dflash2", selected: true });
  await service.rollback({ componentId: "dflash2" });
  await service.inspectHealth({ componentId: "dflash2" });
  await service.remove({ componentId: "dflash2" });

  assert.deepEqual(calls, [
    "getStatus",
    "consent:dflash2:true",
    "channel:dflash2:preview",
    "preview:dflash2",
    "install:dflash2",
    "select:dflash2:true",
    "rollback:dflash2",
    "health:dflash2",
    "remove:dflash2",
  ]);
});
