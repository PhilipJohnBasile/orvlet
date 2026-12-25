import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCELERATION_COMPONENT_CATALOG,
  ACCELERATION_COMPONENT_IDS,
  accelerationComponentConsentRequestSchema,
  accelerationComponentInstallRequestSchema,
  accelerationComponentRecordSchema,
  evaluateAccelerationCompatibility,
  findAccelerationComponentCatalogEntry,
} from "../src/acceleration-components.js";

test("family discovery carries no unverified release or consent receipt", () => {
  const ids = ACCELERATION_COMPONENT_CATALOG.map((entry) => entry.id);
  assert.deepEqual(ids, [...ACCELERATION_COMPONENT_IDS]);
  assert.equal(new Set(ids).size, 6);
  for (const entry of ACCELERATION_COMPONENT_CATALOG) {
    assert.equal(entry.companionTerms, undefined);
    assert.equal(entry.releases.length, 0);
  }
});

test("compatibility evaluation stays honest across platforms, formats, MTP heads, and loaded targets", () => {
  const dflash2 = findAccelerationComponentCatalogEntry("dflash2");
  const nativeMtp = findAccelerationComponentCatalogEntry("native-mtp");
  const gemma4 = findAccelerationComponentCatalogEntry("gemma4-assistant");
  const hybrid = findAccelerationComponentCatalogEntry("hybrid-ane-gpu");

  const linux = evaluateAccelerationCompatibility(dflash2, { platform: "linux", arch: "x64", installedModels: [] });
  assert.equal(linux.state, "incompatible-platform");
  assert.equal(linux.runtimeVerified, false);

  const unavailable = evaluateAccelerationCompatibility(dflash2, { platform: "darwin", arch: "arm64" });
  assert.equal(unavailable.badgeLabel, "Target inventory unavailable");

  const noModels = evaluateAccelerationCompatibility(dflash2, { platform: "darwin", arch: "arm64", installedModels: [] });
  assert.equal(noModels.state, "requires-target-model");
  assert.equal(noModels.runtimeVerified, false);

  const wrongFormat = evaluateAccelerationCompatibility(dflash2, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "qwen3-8b-gguf", format: "gguf", kind: "chat" }],
  });
  assert.equal(wrongFormat.state, "incompatible-format");

  const matchedLoaded = evaluateAccelerationCompatibility(dflash2, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "mlx-community/Qwen3-8B-4bit", format: "mlx", kind: "chat" }],
    loadedModelId: "mlx-community/Qwen3-8B-4bit",
  });
  assert.equal(matchedLoaded.state, "requires-target-model");
  assert.match(matchedLoaded.badgeLabel, /Exact pair unverified/u);
  assert.deepEqual(matchedLoaded.matchingModelIds, []);
  assert.equal(matchedLoaded.runtimeVerified, false);

  const mtpMissing = evaluateAccelerationCompatibility(nativeMtp, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "mlx-community/Qwen3-8B-4bit", format: "mlx", kind: "chat", mtp: false }],
  });
  assert.equal(mtpMissing.state, "requires-target-model");

  const mtpPresent = evaluateAccelerationCompatibility(nativeMtp, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "mlx-community/DeepSeek-V3-MTP", format: "mlx", kind: "chat", mtp: true }],
  });
  assert.equal(mtpPresent.state, "compatible-declared");

  const gemmaMatch = evaluateAccelerationCompatibility(gemma4, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [{ id: "google/gemma-4-27b-it-mlx", format: "mlx", kind: "chat" }],
  });
  assert.equal(gemmaMatch.state, "requires-target-model");

  const hybridReady = evaluateAccelerationCompatibility(hybrid, {
    platform: "darwin",
    arch: "arm64",
    installedModels: [],
  });
  assert.equal(hybridReady.state, "builtin-ready");
  assert.equal(hybridReady.runtimeVerified, false);
});

test("strict Zod schemas reject malformed component ids, digests, and extra fields", () => {
  assert.equal(
    accelerationComponentConsentRequestSchema.safeParse({
      componentId: "dflash2",
      acceptanceKey: "not-a-sha256",
      accepted: true,
    }).success,
    false,
  );
  assert.equal(
    accelerationComponentInstallRequestSchema.safeParse({
      componentId: "unknown-accel",
    }).success,
    false,
  );
  assert.equal(
    accelerationComponentRecordSchema.safeParse({
      version: 1,
      componentId: "dspark",
      updatedAt: new Date().toISOString(),
      unexpected: true,
    }).success,
    false,
  );
});
