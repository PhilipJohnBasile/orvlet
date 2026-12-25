// Audio input for desktop chat (specs/orvlet-engine-audio-input.md, "Desktop chat attachments"): the
// engine's `audio` capability becomes `supportsAudio` for MLX chat models only, discovery pins it, and
// `supportsAudio` is an optional manual leaf that rules saved before it existed still parse without,
// inheriting the recommended value.
import assert from "node:assert/strict";
import test from "node:test";
import { discoveredModelFromEngine } from "../packages/services/src/model-provider/orvletEnginePort.ts";
import { discoveredModelConfig } from "../packages/services/src/model-provider/providerModelDiscoveryService.ts";
import {
  clearManualModelConfigForOverlay,
  extractManualModelConfig,
} from "../packages/provider/src/config/manual-model-config.ts";

const base = { name: "n", source: "orvlet", path: "/m", sizeBytes: 1, quantization: "4-bit", readiness: "", contextTokens: 8192 };
const inherited = {
  enabled: true,
  properties: {
    contextWindow: 32_768,
    inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
    outputFormat: { supportsText: true },
    supportsToolCall: true,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: false,
    requiresMfjsToolSchema: false,
  },
  optionSpecs: { maxOutputTokens: { max: 8192, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
};

test("engine chat models advertise audio input only when the engine reports audio for an MLX model", () => {
  const unified = discoveredModelFromEngine({ ...base, id: "gemma", format: "mlx", kind: "chat", capabilities: ["text", "vision", "audio"] });
  assert.equal(unified.supportsAudio, true);
  const vision = discoveredModelFromEngine({ ...base, id: "vlm", format: "mlx", kind: "chat", capabilities: ["text", "vision"] });
  assert.equal(vision.supportsAudio, false);
  const gguf = discoveredModelFromEngine({ ...base, id: "gguf", format: "gguf", kind: "chat", capabilities: ["audio"] });
  assert.equal(gguf.supportsAudio, false);
  const embedding = discoveredModelFromEngine({ ...base, id: "e", format: "mlx", kind: "embedding", capabilities: ["audio"] });
  assert.equal(embedding.supportsAudio, undefined);
});

test("discovery pins a reported audio capability and leaves an unreported one to the recommended rules", () => {
  const context = { localChatCompletions: true, runtime: "orvlet-engine" } as const;
  type Pinned = { properties: { inputFormat: { supportsAudio?: boolean } } };
  const unified = discoveredModelFromEngine({ ...base, id: "gemma", format: "mlx", kind: "chat", capabilities: ["vision", "audio"] });
  assert.equal((discoveredModelConfig(inherited as never, unified, context) as Pinned).properties.inputFormat.supportsAudio, true);
  const other = { modelId: "remote", contextWindow: 4096, supportsImage: true };
  const pinned = discoveredModelConfig(inherited as never, other, { localChatCompletions: false, runtime: "openai-compatible" }) as Pinned;
  assert.equal("supportsAudio" in pinned.properties.inputFormat, false, "an unreported value is not pinned");
});

test("supportsAudio is an optional manual leaf that the overlay keeps from the recommended rules", () => {
  const manual = extractManualModelConfig(inherited);
  assert.equal(manual.properties.inputFormat.supportsAudio, false);
  const legacy = structuredClone(inherited) as { properties: { inputFormat: Record<string, unknown> } };
  delete legacy.properties.inputFormat.supportsAudio;
  assert.equal(extractManualModelConfig(legacy).properties.inputFormat.supportsAudio, undefined);
  const recommended = structuredClone(inherited);
  recommended.properties.inputFormat.supportsAudio = true;
  const base = clearManualModelConfigForOverlay(recommended as never) as { properties?: { inputFormat?: Record<string, unknown> } };
  assert.equal(base.properties?.inputFormat?.supportsAudio, true, "a manual rule without it inherits the recommended value");
  assert.equal(base.properties?.inputFormat?.supportsImage, undefined, "manual leaves are still cleared");
});
