// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/appSettingsPatchSchema.parity4d.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  appSettingsPatchSchema,
   appSettingsSchema,
  describeAppSettingFields,
  listWritableAppSettingKeys,
} from "../src/validationAppSettings.js";

test("every writable AppSettings key is registered in appSettingsPatchSchema with zero silent stripping", () => {
  const patchShapeKeys = new Set(Object.keys(appSettingsPatchSchema.shape));
  const writableKeys = listWritableAppSettingKeys();
  const describedKeys = describeAppSettingFields()
    .map((entry) => entry.key)
    .filter((key) => key !== "orvletEndpointOrigin");

  assert.deepEqual(writableKeys, describedKeys);

  const missingKeys = writableKeys.filter((key) => !patchShapeKeys.has(key));
  assert.deepEqual(
    missingKeys,
    [],
    `Writable AppSettings keys missing from appSettingsPatchSchema: ${missingKeys.join(", ")}`,
  );

  // Verify the parity pass #4D target setting keys round-trip through appSettingsPatchSchema.parse without stripping.
  const defaults = appSettingsSchema.parse({});
  const patch = appSettingsPatchSchema.parse({
    usageRetentionDays: 90,
    textGenerators: {
      generators: [
        {
          id: "local-ollama",
          name: "Local Ollama",
          kind: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen2.5:3b",
          enabled: true,
        },
      ],
      purposes: {
        threadTitle: "local-ollama",
        commitMessage: "local-ollama",
        prDescription: "local-ollama",
        voiceTranscriptCleanup: "local-ollama",
      },
    },
    systemPromptProfile: "local-compact-mid",
    externalAgentsKeepRunning: true,
    orvletEngineKeepRunning: true,
    appearancePreferences: {
      version: 1,
      interfaceFont: defaults.appearancePreferences?.interfaceFont ?? "system",
      codeFont: defaults.appearancePreferences?.codeFont ?? "system",
      accent: defaults.appearancePreferences?.accent ?? "default",
      contrast: defaults.appearancePreferences?.contrast ?? "system",
      reduceMotion: defaults.appearancePreferences?.reduceMotion ?? "system",
      composerContext: true,
    },
  });

  assert.equal(patch.usageRetentionDays, 90);
  assert.equal(patch.textGenerators?.purposes.threadTitle, "local-ollama");
  assert.equal(patch.textGenerators?.purposes.commitMessage, "local-ollama");
  assert.equal(patch.textGenerators?.purposes.prDescription, "local-ollama");
  assert.equal(patch.textGenerators?.purposes.voiceTranscriptCleanup, "local-ollama");
  assert.equal(patch.systemPromptProfile, "local-compact-mid");
  assert.equal(patch.externalAgentsKeepRunning, true);
  assert.equal(patch.orvletEngineKeepRunning, true);
  assert.equal(patch.appearancePreferences?.composerContext, true);
});
