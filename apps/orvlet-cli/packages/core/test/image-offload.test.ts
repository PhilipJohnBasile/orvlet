// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/image-offload.test.ts
// Images a model rejects (specs/provider-neutral-models.md): the matcher, the projection that
// replaces images with text notes for a remembered model, and the one-time offload decision with
// its notice event.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage, SessionEvent } from "@orvlet/contracts";
import { isModelImageRejectedError } from "../src/runtime/helpers/model-errors.ts";
import {
  countImageBlocks,
  effectiveModelInputFormat,
  imageRejectingModelKey,
  projectMessagesForInputFormat,
} from "../src/runtime/helpers/media-capability.ts";
import { offloadImagesAfterRejection } from "../src/runtime/methods/image-offload.ts";

const FULL = { supportsImage: true, supportsPdf: false, supportsVideo: false } as never;

function imageMessage(): ModelInputMessage {
  return {
    role: "user",
    content: [
      { type: "text", text: "What is in this picture?" },
      {
        type: "image",
        mediaType: "image/png",
        dataUrl: "data:image/png;base64,AAAA",
        source: { id: "a", kind: "inline", mimeType: "image/png", placeholder: "photo.png" },
      },
    ],
  } as ModelInputMessage;
}

test("the matcher recognizes image refusals and nothing else", () => {
  for (const message of [
    "Model does not support images. Please use a model that does.",
    "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj",
    "Invalid image data",
    "Could not process image",
    "Invalid content type. image_url is only supported by certain models.",
    "This model doesn't support vision",
    "Images are not supported by this endpoint",
  ]) {
    assert.equal(isModelImageRejectedError(new Error(message)), true, message);
  }
  assert.equal(isModelImageRejectedError({ message: "Bad request", cause: new Error("unsupported image format") }), true);
  assert.equal(isModelImageRejectedError({ message: "x", context: { providerMessage: "image too large: 25MB" } }), true);
  assert.equal(isModelImageRejectedError({ code: "image_too_large" }), true);
  for (const message of [
    "Rate limit reached",
    "The prompt is too long for the context window of this model",
    "Incorrect API key provided",
    "Invalid request: messages[3] is malformed",
    "image context exceeded the maximum context length",
  ]) {
    assert.equal(isModelImageRejectedError(new Error(message)), false, message);
  }
});

test("a remembered model gets text notes instead of images; others keep them", () => {
  const messages = [imageMessage()];
  assert.equal(countImageBlocks(messages), 1);
  assert.equal(effectiveModelInputFormat(FULL, false), FULL);
  const textOnly = effectiveModelInputFormat(FULL, true);
  assert.equal((textOnly as { supportsImage: boolean }).supportsImage, false);
  const projected = projectMessagesForInputFormat(messages, textOnly);
  assert.equal(projected.omittedImageCount, 1);
  assert.equal(countImageBlocks(projected.messages), 0);
  assert.match(JSON.stringify(projected.messages), /photo\.png/u);
  // The conversation itself keeps the image.
  assert.equal(countImageBlocks(messages), 1);
  assert.equal(projectMessagesForInputFormat(messages, FULL).omittedImageCount, 0);
});

function fakeRuntime() {
  const events: SessionEvent[] = [];
  const warnings: unknown[] = [];
  const runtime = {
    imageRejectingModels: undefined as Set<string> | undefined,
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    createEvent: (type: string, payload: unknown) => ({ type, payload, timestamp: new Date() }),
    appendEvent: async (event: SessionEvent) => {
      events.push(event);
    },
  };
  return { runtime, events, warnings };
}

const model = {
  providerId: "local",
  modelId: "text-only-llm",
  properties: { inputFormat: FULL },
} as never;

test("the offload happens once per model, only for image refusals of requests with images", async () => {
  const { runtime, events, warnings } = fakeRuntime();
  const turnEvents: SessionEvent[] = [];
  const base = { model, events: turnEvents, traceContext: { traceId: "t", spanId: "s" } as never };

  assert.equal(
    await offloadImagesAfterRejection(runtime as never, { ...base, error: new Error("Rate limit reached"), messages: [imageMessage()] }),
    false,
  );
  assert.equal(
    await offloadImagesAfterRejection(runtime as never, {
      ...base,
      error: new Error("does not support images"),
      messages: [{ role: "user", content: "no images" } as ModelInputMessage],
    }),
    false,
  );
  assert.equal(runtime.imageRejectingModels, undefined);

  const rejection = new Error("Model does not support images");
  assert.equal(
    await offloadImagesAfterRejection(runtime as never, { ...base, error: rejection, messages: [imageMessage(), imageMessage()] }),
    true,
  );
  assert.equal(runtime.imageRejectingModels?.has(imageRejectingModelKey({ providerId: "local", modelId: "text-only-llm" })), true);
  // The next request projection reports whether local vision actually read the images.
  assert.equal(events.length, 0);
  assert.equal(turnEvents.length, 0);
  assert.equal(warnings.length, 1);

  // A second rejection of the same model ends the turn as before: no loop.
  assert.equal(
    await offloadImagesAfterRejection(runtime as never, { ...base, error: rejection, messages: [imageMessage()] }),
    false,
  );
  assert.equal(events.length, 0);

  // A model whose settings already say "no image input" never needed the offload.
  const { runtime: other } = fakeRuntime();
  assert.equal(
    await offloadImagesAfterRejection(other as never, {
      ...base,
      model: { ...(model as object), properties: { inputFormat: { supportsImage: false } } } as never,
      error: rejection,
      messages: [imageMessage()],
    }),
    false,
  );
});
