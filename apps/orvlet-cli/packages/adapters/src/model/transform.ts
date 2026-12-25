// ============================================================
// Vercel AI SDK protocol transforms
// ============================================================

import { type ModelMessage as AiSdkModelMessage, type ToolResultPart } from "ai";
import {
  ModelErrorCode,
  modelMessageContentToText,
  type ModelCacheControl,
  type ModelInputMessage,
  type ModelMessageContent,
  type ModelMessageContentBlock,
} from "@orvlet/contracts";
import { AiSdkModelAdapterError } from "./errors.js";
import { providerOptionsForReasoningBlock } from "./anthropic-reasoning-metadata.js";
import {
  shouldTextifyStructuredToolResults,
  toStructuredToolResultText,
  toToolResultMediaUserParts,
  toolResultHasVideoMedia,
} from "./tool-result-media-projection.js";
import { dataUrlToDataContent, unsupportedInputMediaText } from "./media-transform-policy.js";
import { normalizeOpenAiCompatibleSystemMessages } from "./system-message-compat.js";
import type { AiSdkMessageTransformOptions } from "./transform-options.js";
import { toAiSdkUserContent } from "./transform-user-content.js";
import { nativeToolResultValue, projectOutboundToolCall } from "./native-tool-wire.js";
import {
  hasOpenAiEncryptedReasoning,
  isOpenAiResponsesStatelessReplayBoundary,
  orderedAssistantItems,
  resolveApiFormat,
  toOpenAiResponsesReplayContent,
  type OrderedAssistantItem,
} from "./transform-assistant-replay.js";
export type { AiSdkMessageTransformOptions } from "./transform-options.js";
export { hasOpenAiEncryptedReasoning, orderedAssistantItems, type OrderedAssistantItem };

type AiSdkAssistantMessage = Extract<AiSdkModelMessage, { role: "assistant" }>;
type AiSdkAssistantContent = AiSdkAssistantMessage["content"];
type AiSdkAssistantContentPart = Extract<AiSdkAssistantContent, unknown[]>[number];
type AiSdkToolResultOutput = ToolResultPart["output"];
type AiSdkProviderOptions = NonNullable<
  Extract<AiSdkModelMessage, { role: "system" }>["providerOptions"]
>;

export function toAiSdkMessages(
  messages: ModelInputMessage[],
  options: AiSdkMessageTransformOptions = {},
): AiSdkModelMessage[] {
  const normalizedMessages =
    options.providerKind === "openai-compatible"
      ? normalizeOpenAiCompatibleSystemMessages(messages)
      : messages;
  const isOpenAiResponsesStatelessReplay = isOpenAiResponsesStatelessReplayBoundary(options);

  // History calls that travel as native items, so their results become the matching output items.
  const nativeCalls = new Map<string, "apply_patch" | "shell">();
  const toolNames = new Map<string, string>();
  if (options.toolWire) {
    for (const message of normalizedMessages) {
      for (const toolCall of message.role === "assistant" ? (message.toolCalls ?? []) : []) {
        const projected = projectOutboundToolCall(toolCall, options.toolWire);
        if (projected.native) nativeCalls.set(toolCall.id, projected.native);
        toolNames.set(toolCall.id, projected.toolName);
      }
    }
  }

  const transformedMessages: AiSdkModelMessage[] = [];
  let pendingToolMediaParts: Extract<AiSdkUserContent, unknown[]> = [];
  const textifyStructuredToolResults = shouldTextifyStructuredToolResults(options);
  const flushPendingToolMedia = () => {
    if (pendingToolMediaParts.length === 0) return;
    transformedMessages.push({ role: "user", content: pendingToolMediaParts });
    pendingToolMediaParts = [];
  };

  for (const message of normalizedMessages) {
    if (message.role !== "tool") {
      flushPendingToolMedia();
    }

    switch (message.role) {
      case "system":
        transformedMessages.push({
          role: "system",
          content: modelMessageContentToText(message.content),
          ...providerOptionsForCacheControl(message.cacheControl),
        });
        break;

      case "user":
        transformedMessages.push({
          role: "user",
          content: toAiSdkUserContent(message.content, options),
          ...providerOptionsForCacheControl(message.cacheControl),
        });
        break;

      case "assistant": {
        const content = toAiSdkAssistantContent(message.content, message.toolCalls, options);
        transformedMessages.push({
          role: "assistant",
          content: isOpenAiResponsesStatelessReplay
            ? toOpenAiResponsesReplayContent(content, options)
            : content,
          ...providerOptionsForCacheControl(message.cacheControl),
        });
        break;
      }

      case "tool": {
        if (!message.toolCallId || message.toolName === undefined) {
          throw new AiSdkModelAdapterError(
            ModelErrorCode.InvalidModelRequest,
            "Tool model messages require toolCallId and toolName",
            { context: { role: message.role } },
          );
        }
        const native = nativeCalls.get(message.toolCallId);
        if (native) {
          transformedMessages.push({
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: message.toolCallId,
                toolName: toolNames.get(message.toolCallId) ?? message.toolName,
                output: { type: "json", value: nativeToolResultValue(native, message.content, message.isError === true) },
              } as ToolResultPart,
            ],
            ...providerOptionsForCacheControl(message.cacheControl),
          });
          break;
        }
        const toolName = toolNames.get(message.toolCallId) ?? projectToolNameForProvider(message.toolName, options);
        // Include video in tool results for all provider kinds via forced textify + the back projections:
        // The AI SDK tool result part has no video variable; the anthropic embedded path also loses video content.
        const messageTextifyToolResult =
          textifyStructuredToolResults || toolResultHasVideoMedia(message.content);

        const toolMediaParts =
          messageTextifyToolResult && message.isError !== true
            ? toToolResultMediaUserParts(message.content, {
                ...options,
                toolName,
              })
            : [];
        transformedMessages.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: message.toolCallId,
              toolName,
              output: toAiSdkToolResultOutput(
                message.content,
                options,
                message.isError === true,
                messageTextifyToolResult,
              ),
            },
          ],
          ...providerOptionsForCacheControl(message.cacheControl),
        });
        pendingToolMediaParts.push(...toolMediaParts);
        break;
      }
    }
  }

  flushPendingToolMedia();
  return transformedMessages;
}

type AiSdkUserContent = Extract<AiSdkModelMessage, { role: "user" }>["content"];

function toAiSdkToolResultOutput(
  content: ModelMessageContent,
  options: AiSdkMessageTransformOptions,
  isError = false,
  textifyStructuredContent = false,
): AiSdkToolResultOutput {
  if (isError) {
    return { type: "error-text", value: modelMessageContentToText(content) };
  }

  if (typeof content === "string") return { type: "text", value: content };

  if (textifyStructuredContent) {
    return { type: "text", value: toStructuredToolResultText(content, options) };
  }

  if (options.stripMedia) {
    return { type: "text", value: modelMessageContentToText(content) };
  }

  const value = content.flatMap((block) => contentBlockToAiSdkToolResultParts(block, options));
  return value.length > 0
    ? { type: "content", value }
    : { type: "text", value: modelMessageContentToText(content) };
}

function contentBlockToAiSdkToolResultParts(
  block: ModelMessageContentBlock,
  options: AiSdkMessageTransformOptions,
): Extract<AiSdkToolResultOutput, { type: "content" }>["value"] {
  switch (block.type) {
    case "text":
      return block.text.length > 0 ? [{ type: "text", text: block.text }] : [];

    case "reasoning":
      return [];

    case "image": {
      const unsupportedText = unsupportedInputMediaText(block, options.inputFormat);
      if (unsupportedText) {
        return [
          {
            type: "text",
            text: unsupportedText,
          },
        ];
      }
      const data = dataUrlToDataContent(block.dataUrl);
      if (!data) {
        return [
          { type: "text", text: "ERROR: Image file is empty or corrupted. Inform the user." },
        ];
      }
      return [{ type: "image-data", data: data.data, mediaType: block.mediaType }];
    }

    case "video": {
      const unsupportedText = unsupportedInputMediaText(block, options.inputFormat);
      if (unsupportedText) {
        return [
          {
            type: "text",
            text: unsupportedText,
          },
        ];
      }
      // AI SDK tool result part has no video variation: video media is unified by tool-result-media-projection
      // Destroyed in the back user part (toolResultHasVideoMedia to contain video of tool result in all
      // provider kind Up forced textify), There is no insert here part.
      return [];
    }

    case "file": {
      if (block.text !== undefined && block.text.length > 0) {
        return [{ type: "text", text: block.text }];
      }
      const unsupportedText = unsupportedInputMediaText(block, options.inputFormat);
      if (unsupportedText) {
        return [
          {
            type: "text",
            text: unsupportedText,
          },
        ];
      }
      const data = block.dataUrl ? dataUrlToDataContent(block.dataUrl) : undefined;
      if (data) {
        return [
          {
            type: "file-data",
            data: data.data,
            mediaType: block.mediaType,
            ...(block.name ? { filename: block.name } : {}),
          },
        ];
      }
      return [{ type: "text", text: modelMessageContentToText([block]) }];
    }

    case "resource_link":
      return [{ type: "text", text: modelMessageContentToText([block]) }];
  }
}

type ModelInputToolCall = NonNullable<ModelInputMessage["toolCalls"]>[number];

function toAiSdkAssistantContent(
  content: ModelMessageContent,
  toolCalls: ModelInputMessage["toolCalls"],
  options: AiSdkMessageTransformOptions,
): AiSdkAssistantContent {
  if (typeof content === "string" && !toolCalls?.length) {
    return content;
  }

  const toToolCallPart = (toolCall: ModelInputToolCall): AiSdkAssistantContentPart => {
    const projected = projectOutboundToolCall(toolCall, options.toolWire);
    return {
      type: "tool-call",
      toolCallId: toolCall.id,
      toolName:
        projected.toolName === toolCall.name
          ? projectToolNameForProvider(toolCall.name, options)
          : projected.toolName,
      input: projected.input,
    };
  };

  const ordered =
    typeof content === "string" ? undefined : orderedAssistantItems(content, toolCalls);
  if (ordered) {
    // Emit interleaved reasoning, text, and tool-call parts in exact blockIndex order without
    // leaking blockIndex into wire provider parts.
    return ordered.flatMap((item) =>
      item.kind === "content"
        ? contentBlockToAiSdkAssistantParts(item.block, options)
        : [toToolCallPart(item.call)],
    );
  }

  const toolCallParts = toolCalls?.map(toToolCallPart) ?? [];
  const contentParts =
    typeof content === "string"
      ? content.length > 0
        ? [{ type: "text" as const, text: content }]
        : []
      : content.flatMap((block) => contentBlockToAiSdkAssistantParts(block, options));

  return [...contentParts, ...toolCallParts];
}

function contentBlockToAiSdkAssistantParts(
  block: ModelMessageContentBlock,
  options: AiSdkMessageTransformOptions,
): AiSdkAssistantContentPart[] {
  switch (block.type) {
    case "text":
      return block.text.length > 0 ? [{ type: "text", text: block.text }] : [];

    case "reasoning": {
      // Remove empty reasoning shells lacking both text and provider metadata so Anthropic
      // normalization does not misinterpret them as valid signed thinking blocks.
      if (block.text.length === 0 && Object.keys(block.providerOptions ?? {}).length === 0) {
        return [];
      }
      const providerOptions = providerOptionsForReasoningBlock(block, options);

      return [
        {
          type: "reasoning",
          text: block.text,
          ...providerOptions,
        } as AiSdkAssistantContentPart,
      ];
    }

    case "image":
    case "video":
    case "file":
    case "resource_link": {
      const text = modelMessageContentToText([block]);
      return text.length > 0 ? [{ type: "text", text }] : [];
    }
  }
}

function projectToolNameForProvider(
  toolName: unknown,
  options: AiSdkMessageTransformOptions,
): string {
  if (typeof toolName !== "string") {
    throw new AiSdkModelAdapterError(
      ModelErrorCode.InvalidModelRequest,
      "Tool model messages require toolCallId and toolName",
    );
  }
  if (toolName.trim().length > 0) return toolName;

  const apiFormat = resolveApiFormat(options);
  if (apiFormat !== undefined) {
    return apiFormat === "anthropic-messages" ? toolName : "empty_tool_name";
  }

  // OpenAI-compatible wire cannot reliably accept an empty function name, while Anthropic replay
  // preserves the original historical name; substitute only at the provider projection boundary.
  return options.providerKind === "anthropic" ? toolName : "empty_tool_name";
}

function providerOptionsForCacheControl(
  cacheControl: ModelCacheControl | undefined,
): { providerOptions: AiSdkProviderOptions } | Record<string, never> {
  if (!cacheControl) {
    return {};
  }

  return {
    providerOptions: {
      anthropic: {
        cacheControl: { ...cacheControl },
      },
    },
  };
}
