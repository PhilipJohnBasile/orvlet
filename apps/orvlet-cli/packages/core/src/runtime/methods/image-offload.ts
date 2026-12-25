// A model request that failed because of its images is repeated once without them
// (specs/provider-neutral-models.md "Images a model rejects"). The task remembers the model, so
// later requests to it carry text notes instead of images; the conversation keeps the images.

import { traceContextToLogContext } from "../deps.js";
import type {
  Model,
  ModelInputMessage,
  SessionEvent,
  TraceContext,
} from "@orvlet/contracts";
import { isModelImageRejectedError } from "../helpers/model-errors.js";
import { countImageBlocks, imageRejectingModelKey } from "../helpers/media-capability.js";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * Returns true when the failed request carried images the model rejected and the step should run
 * again without them. At most once per model per task.
 */
export async function offloadImagesAfterRejection(
  runtime: AgentRuntimeInternal,
  input: {
    error: unknown;
    messages: readonly ModelInputMessage[];
    model: Model;
    events: SessionEvent[];
    traceContext: TraceContext;
  },
): Promise<boolean> {
  const key = imageRejectingModelKey(input.model);
  if (runtime.imageRejectingModels?.has(key)) return false;
  if (!input.model.properties.inputFormat.supportsImage) return false;
  const imageCount = countImageBlocks(input.messages);
  if (imageCount === 0) return false;
  if (!isModelImageRejectedError(input.error)) return false;

  runtime.imageRejectingModels ??= new Set<string>();
  runtime.imageRejectingModels.add(key);
  runtime.logger?.warn("Model rejected images; repeating with local vision assist", {
    ...traceContextToLogContext(input.traceContext),
    event: "model.request.images_offloaded",
    model: key,
    module: "core.runtime",
    omittedImageCount: imageCount,
    status: "completed",
  });
  // The request projection reports the actual description/unread result once it is known.
  return true;
}
