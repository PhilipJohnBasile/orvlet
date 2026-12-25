import {
  createUnsupportedModelInputMediaText,
  getUnsupportedModelInputMediaKind,
  isProviderVisibleModelInputMediaBlock,
  isProviderVisiblePdfModelInputBlock,
  isProviderVisibleVideoModelInputBlock,
  traceContextToLogContext,
} from "../deps.js";
import type {
  Logger,
  ModelInputFormat,
  ModelInputMessage,
  ModelMessageContentBlock,
  TraceContext,
} from "../deps.js";

export interface MediaCapabilityProjection {
  messages: ModelInputMessage[];
  omittedImageCount: number;
  omittedMediaCount: number;
  omittedPdfCount: number;
  omittedVideoCount: number;
  retainedMediaCount: number;
}

export function projectMessagesForInputFormat(
  messages: ModelInputMessage[],
  inputFormat: ModelInputFormat,
): MediaCapabilityProjection {
  if (inputFormat.supportsImage && inputFormat.supportsPdf && inputFormat.supportsVideo && inputFormat.supportsAudio) {
    return {
      messages,
      omittedImageCount: 0,
      omittedMediaCount: 0,
      omittedPdfCount: 0,
      omittedVideoCount: 0,
      retainedMediaCount: countProviderVisibleMedia(messages),
    };
  }

  let omittedOtherMediaCount = 0;
  let omittedImageCount = 0;
  let omittedPdfCount = 0;
  let omittedVideoCount = 0;
  let retainedMediaCount = 0;
  let changed = false;

  const projectedMessages = messages.map((message) => {
    if (!Array.isArray(message.content)) {
      return message;
    }

    let messageChanged = false;
    const content = message.content.map((block) => {
      const replacement = unsupportedMediaReplacement(block, inputFormat);
      if (!replacement) {
        if (isProviderVisibleModelInputMediaBlock(block)) retainedMediaCount++;
        return cloneContentBlock(block);
      }

      messageChanged = true;
      changed = true;
      if (block.type === "image") omittedImageCount++;
      else if (isProviderVisiblePdfModelInputBlock(block)) omittedPdfCount++;
      else if (isProviderVisibleVideoModelInputBlock(block)) omittedVideoCount++;
      else omittedOtherMediaCount++;
      return replacement;
    });

    if (!messageChanged) {
      return message;
    }

    return {
      ...message,
      cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
      content,
      toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    };
  });

  const omittedMediaCount =
    omittedImageCount + omittedPdfCount + omittedVideoCount + omittedOtherMediaCount;
  return {
    messages: changed ? projectedMessages : messages,
    omittedImageCount,
    omittedMediaCount,
    omittedPdfCount,
    omittedVideoCount,
    retainedMediaCount,
  };
}

export function logMediaCapabilityProjection(
  logger: Logger | undefined,
  traceContext: TraceContext,
  projection: MediaCapabilityProjection,
  options: { event: string; message: string; model: string },
): void {
  if (projection.omittedMediaCount === 0) return;
  logger?.debug(options.message, {
    ...traceContextToLogContext(traceContext),
    event: options.event,
    model: options.model,
    module: "core.runtime",
    omittedImageCount: projection.omittedImageCount,
    omittedMediaCount: projection.omittedMediaCount,
    omittedPdfCount: projection.omittedPdfCount,
    omittedVideoCount: projection.omittedVideoCount,
    retainedMediaCount: projection.retainedMediaCount,
    status: "completed",
  });
}

function unsupportedMediaReplacement(
  block: ModelMessageContentBlock,
  inputFormat: ModelInputFormat,
): ModelMessageContentBlock | undefined {
  const unsupportedKind = getUnsupportedModelInputMediaKind(block, inputFormat);
  return unsupportedKind
    ? { type: "text", text: createUnsupportedModelInputMediaText(block, unsupportedKind) }
    : undefined;
}

function countProviderVisibleMedia(messages: ModelInputMessage[]): number {
  return messages.reduce((count, message) => {
    if (!Array.isArray(message.content)) return count;
    return count + message.content.filter(isProviderVisibleModelInputMediaBlock).length;
  }, 0);
}

function cloneContentBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  switch (block.type) {
    case "image":
    case "video":
    case "file":
      return { ...block, source: block.source ? { ...block.source } : undefined };
    case "text":
    case "reasoning":
    case "resource_link":
      return { ...block };
  }
}

/** `provider/model` key under which a task remembers that a model rejected images. */
export function imageRejectingModelKey(model: { providerId: string; modelId: string }): string {
  return `${model.providerId}/${model.modelId}`;
}

/**
 * The input format a request is built with: a model the task saw reject images is treated as
 * text-only for the rest of the task (specs/provider-neutral-models.md "Images a model rejects").
 */
export function effectiveModelInputFormat(
  inputFormat: ModelInputFormat,
  imagesRejected: boolean,
): ModelInputFormat {
  return imagesRejected && inputFormat.supportsImage
    ? { ...inputFormat, supportsImage: false }
    : inputFormat;
}

/** Image blocks a request would carry (all messages, including tool results). */
export function countImageBlocks(messages: readonly ModelInputMessage[]): number {
  return messages.reduce((count, message) => {
    if (!Array.isArray(message.content)) return count;
    return count + message.content.filter((block) => block.type === "image").length;
  }, 0);
}
