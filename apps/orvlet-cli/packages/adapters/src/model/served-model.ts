// The model an OpenAI-compatible server reported it served (the `model` field of an answer or of its
// stream chunks), read into provider metadata so `/session` can name the model that actually answered
// (specs/model-cost-and-budgets.md, "/session", "Served model"). Display only; nothing leaves the machine.
import type { MetadataExtractor } from "@ai-sdk/openai-compatible";
import { normalizeServedModelId } from "@orvlet/shared/served-model-id";

/** The provider-metadata key the runtime stores (`providerMetadata.orvletServedModel.modelId`). */
export const SERVED_MODEL_METADATA_KEY = "orvletServedModel";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// The reported value is stored only as a plain model file or name: no path, home folder, user name,
// hidden or control characters, and at most 200 characters (packages/shared/src/served-model-id.ts).
export { normalizeServedModelId };

function metadata(modelId: string | undefined) {
  return modelId ? { [SERVED_MODEL_METADATA_KEY]: { modelId } } : undefined;
}

/** Reads `model` from a whole answer, or the last stream chunk that carries one. */
export const servedModelMetadataExtractor: MetadataExtractor = {
  extractMetadata: async ({ parsedBody }) => metadata(normalizeServedModelId(record(parsedBody)?.model)),
  createStreamExtractor: () => {
    let latest: string | undefined;
    return {
      processChunk(parsedChunk: unknown) {
        const modelId = normalizeServedModelId(record(parsedChunk)?.model);
        if (modelId) latest = modelId;
      },
      buildMetadata: () => metadata(latest),
    };
  },
};
