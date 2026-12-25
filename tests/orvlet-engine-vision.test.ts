// Orvlet Engine image input (specs/orvlet-engine-vision.md): the engine's `vision` capability becomes
// `supportsImage` for MLX chat models only, discovery pins it in the model's configuration, and a
// text-only model keeps getting the agent's text note instead of images.
import assert from "node:assert/strict";
import test from "node:test";
import { discoveredModelFromEngine } from "../packages/services/src/model-provider/orvletEnginePort.ts";
import { discoveredModelConfig } from "../packages/services/src/model-provider/providerModelDiscoveryService.ts";
import {
  createUnsupportedModelInputMediaText,
  getUnsupportedModelInputMediaKind,
} from "../apps/orvlet-cli/packages/contracts/src/model/media-policy.ts";

const base = { name: "n", source: "huggingface", path: "/m", sizeBytes: 1, quantization: "4-bit", readiness: "", contextTokens: 8192 };

test("engine chat models advertise image input when the engine reports vision (MLX or GGUF with mmproj)", () => {
  const vision = discoveredModelFromEngine({ ...base, id: "vlm", format: "mlx", kind: "chat", capabilities: ["text", "vision"] });
  assert.equal(vision.supportsImage, true);
  const bf16 = discoveredModelFromEngine({ ...base, id: "smol", format: "safetensors", kind: "chat", capabilities: ["text", "vision"] });
  assert.equal(bf16.supportsImage, true);
  const text = discoveredModelFromEngine({ ...base, id: "llm", format: "mlx", kind: "chat", capabilities: ["text", "tools"] });
  assert.equal(text.supportsImage, false);
  const none = discoveredModelFromEngine({ ...base, id: "old", format: "mlx", kind: "chat" });
  assert.equal(none.supportsImage, false);
  // GGUF chat models accept images when the engine discovered a sibling mmproj projector and advertised `vision`.
  const ggufVision = discoveredModelFromEngine({ ...base, id: "gguf-vlm", format: "gguf", kind: "chat", capabilities: ["text", "vision"] });
  assert.equal(ggufVision.supportsImage, true);
  const ggufText = discoveredModelFromEngine({ ...base, id: "gguf-llm", format: "gguf", kind: "chat", capabilities: ["text"] });
  assert.equal(ggufText.supportsImage, false);
  const embedding = discoveredModelFromEngine({ ...base, id: "e", format: "mlx", kind: "embedding", capabilities: ["embedding"] });
  assert.equal(embedding.supportsImage, undefined);
});

test("discoveredModelFromEngine forwards kvCacheBytesPerToken from hybrid bytes or shape geometry", () => {
  const explicit = discoveredModelFromEngine({
    ...base,
    id: "hybrid",
    format: "mlx",
    kind: "chat",
    layers: 48,
    kvHeads: 12,
    headSize: 128,
    kvBytesPerToken: 73_728,
  });
  assert.equal(explicit.kvCacheBytesPerToken, 73_728);
  const derived = discoveredModelFromEngine({
    ...base,
    id: "dense",
    format: "mlx",
    kind: "chat",
    layers: 28,
    kvHeads: 8,
    headSize: 128,
  });
  assert.equal(derived.kvCacheBytesPerToken, 28 * 8 * 128 * 2 * 2);
});

test("discovery pins the engine's image support in the model configuration", () => {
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
  const context = { localChatCompletions: true, runtime: "orvlet-engine" } as const;
  const config = (model: ReturnType<typeof discoveredModelFromEngine>) =>
    discoveredModelConfig(inherited as never, model, context) as { properties: { inputFormat: { supportsImage: boolean } } };
  const vision = discoveredModelFromEngine({ ...base, id: "vlm", format: "mlx", kind: "chat", capabilities: ["vision"] });
  assert.equal(config(vision).properties.inputFormat.supportsImage, true);
  const text = discoveredModelFromEngine({ ...base, id: "llm", format: "mlx", kind: "chat", capabilities: ["text"] });
  assert.equal(config(text).properties.inputFormat.supportsImage, false);
});

test("a text-only engine model gets the agent's text note in place of images", () => {
  // The agent's media projection (core runtime helpers/media-capability.ts) uses this policy.
  const image = { type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA" };
  const format = { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false };
  const text = discoveredModelFromEngine({ ...base, id: "llm", format: "mlx", kind: "chat", capabilities: ["text"] });
  const kind = getUnsupportedModelInputMediaKind(image, { ...format, supportsImage: text.supportsImage ?? false });
  assert.equal(kind, "image input");
  assert.match(createUnsupportedModelInputMediaText(image, "image input"), /does not support image input/);
  const vision = discoveredModelFromEngine({ ...base, id: "vlm", format: "mlx", kind: "chat", capabilities: ["vision"] });
  assert.equal(getUnsupportedModelInputMediaKind(image, { ...format, supportsImage: vision.supportsImage ?? false }), undefined);
});
