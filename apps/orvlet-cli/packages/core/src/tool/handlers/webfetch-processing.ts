import {
  CoreErrorType,
  createCoreError,
  runWithModelInvocationContext,
  type ModelInputMessage,
  type WebFetchInput,
} from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import { MAX_MODEL_INPUT_CHARS, WEBFETCH_TOOL_NAME } from "./webfetch-constants.js";
import { truncateContentForModel } from "./webfetch-content.js";
import { webFetchCharBudget, webFetchDroppedNote } from "./webfetch-context-fit.js";
import { webFetchError } from "./webfetch-errors.js";
import { traceFromContext } from "./webfetch-trace.js";
import type { CachedFetchContent } from "./webfetch-types.js";

interface WebFetchProcessingOptions {
  preapprovedUrl?: boolean;
}

export async function processFetchedContent(
  input: WebFetchInput,
  fetched: CachedFetchContent,
  context: ToolExecutionContext,
  options: WebFetchProcessingOptions = {},
): Promise<{ result: string; truncated: boolean }> {
  const budget = webFetchCharBudget(context.model?.properties.contextWindow, context.contextUsagePort?.usedTokens());
  if (shouldReturnMarkdownDirectly(fetched, options)) {
    const direct = truncateContentForModel(fetched.content, budget);
    return direct.truncated
      ? {
          result: `${direct.content.slice(0, direct.keptChars)}\n\n${webFetchDroppedNote(direct.droppedChars, direct.keptChars)}`,
          truncated: true,
        }
      : { result: fetched.content, truncated: false };
  }

  const model = context.model;
  if (!model) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Model is not configured for WebFetch prompt processing",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: WEBFETCH_TOOL_NAME,
        },
        recoverable: false,
      },
    );
  }

  const { content, truncated, keptChars, droppedChars } = truncateContentForModel(fetched.content, budget);
  const messages: ModelInputMessage[] = [
    {
      role: "user",
      content: buildProcessingPrompt(content, input.prompt, options.preapprovedUrl === true),
    },
  ];

  try {
    const result = await runWithModelInvocationContext(
      {
        metadata: {
          querySource: "web_fetch_processing",
          traceId: context.traceId,
          toolCallId: context.toolCallId,
          toolName: WEBFETCH_TOOL_NAME,
        },
        modelRequestSessionType: "other",
        oneShotSideRequest: true,
        modelCall: { operation: "web_fetch_processing" },
        traceContext: traceFromContext(context),
      },
      () =>
        model.generateText({
          messages,
          tools: [],
          options: {
            ...auxiliaryModelOptions(model),
            maxOutputTokens: Math.min(4096, model.optionSpecs.maxOutputTokens.max),
          },
          abortSignal: context.abortSignal,
        }),
    );

    const answer = result.text.trim() || "WebFetch completed, but the extraction model returned no text.";
    return {
      result: truncated ? `${answer}\n\n${webFetchDroppedNote(droppedChars, keptChars)}` : answer,
      truncated,
    };
  } catch (error) {
    throw webFetchError(
      "ProcessingFailed",
      error instanceof Error ? error.message : "WebFetch prompt processing failed",
      {
        url: fetched.finalUrl,
      },
      error,
    );
  }
}

function shouldReturnMarkdownDirectly(
  fetched: CachedFetchContent,
  options: WebFetchProcessingOptions,
): boolean {
  return (
    options.preapprovedUrl === true &&
    fetched.contentType.toLowerCase().includes("text/markdown") &&
    fetched.content.length < MAX_MODEL_INPUT_CHARS
  );
}

function buildProcessingPrompt(content: string, prompt: string, preapprovedUrl: boolean): string {
  const instruction = preapprovedUrl
    ? "Answer concisely using the fetched page above, including key technical details or code examples when helpful."
    : [
        "Answer briefly using only the fetched document above:",
        " - Summarize in your own words; keep any verbatim excerpt inside quotation marks and under 125 characters.",
        " - Respect open-source license terms when citing code, and never reproduce song lyrics.",
      ].join("\n");

  return `
Web page content:
---
${content}
---

${prompt}

${instruction}
`;
}
