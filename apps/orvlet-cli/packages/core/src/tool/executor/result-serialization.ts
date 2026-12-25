import {
  modelMessageContentToText,
  type Model,
  type ModelMessageContent,
  type ToolResultBudget,
  type TraceContext,
} from "@orvlet/contracts";
import type { ToolEntry, ToolResultSerialization } from "../types.js";
import { formatHookAdditionalContexts } from "./hook-flow.js";
import {
  formatGenericPersistedOutputContent,
  isPersistedOutputContent,
  PERSISTED_OUTPUT_PREVIEW_CHARS,
  type PersistedOutputReductionSink,
} from "../result-persistence-format.js";
import { sha256Hex } from "../tool-output-retrieval.js";
import {
  reductionMetadata,
  renderWithinBudget,
  serializeWholeOutputFile,
  type RenderedEnvelope,
} from "./result-serialization-whole-output.js";
import {
  appendHookToPersistedArtifactPreview,
  appendHookToStringContent,
  fitContentWithSuffix,
  projectHookAugmentedModelContent,
} from "./result-content-projection.js";
import type { ToolExecutorDeps } from "./types.js";
import {
  isSavedUntrustedWebContent,
  markSavedUntrustedWebContent,
  markUntrustedWebContent,
  savedUntrustedWebText,
  UNTRUSTED_WEB_CONTENT_TOOL_NAMES,
} from "./untrusted-web-content.js";
import { isRecord } from "./utils.js";

const DEFAULT_RESULT_BUDGET: ToolResultBudget = {
  maxInlineBytes: 100_000,
  maxModelBytes: 100_000,
  strategy: "truncate",
  preview: {
    direction: "head",
  },
};

export {
  MODEL_TOOL_RESULT_MIN_BYTES,
  resolveModelToolResultLimitBytes,
} from "./result-serialization-limits.js";
import { resolveModelToolResultLimitBytes } from "./result-serialization-limits.js";

/** Characters of head and tail excerpt shown for output saved to a file. */
export function resolvePersistedPreviewChars(modelLimitBytes: number | undefined): number {
  return modelLimitBytes === undefined
    ? PERSISTED_OUTPUT_PREVIEW_CHARS
    : Math.min(PERSISTED_OUTPUT_PREVIEW_CHARS, Math.floor(modelLimitBytes / 6));
}

export async function serializeOutput(
  deps: ToolExecutorDeps,
  output: unknown,
  entry: ToolEntry,
  traceContext: TraceContext,
  toolCallId: string,
  signal: AbortSignal,
  model?: Pick<Model, "properties">,
): Promise<ToolResultSerialization> {
  const effectiveBudget: ToolResultBudget = entry.resultBudget ?? DEFAULT_RESULT_BUDGET;
  const modelContextWindow = model?.properties.contextWindow;
  const includeReadToolOutputHint = !(
    modelContextWindow !== undefined &&
    Number.isFinite(modelContextWindow) &&
    modelContextWindow > 0 &&
    modelContextWindow <= 16_384
  );
  const modelLimitBytes = resolveModelToolResultLimitBytes(modelContextWindow);
  const previewChars = resolvePersistedPreviewChars(modelLimitBytes);
  const formatted = stringifyOutputForModel(output, entry);
  // Workflow actors see web content marked as untrusted data (specs/dynamic-workflows.md).
  const modelContent = deps.markUntrustedWebContent
    ? await markForWorkflowActor(deps, entry, output, formatted, signal)
    : formatted;
  const markedWebResult =
    deps.markUntrustedWebContent === true && UNTRUSTED_WEB_CONTENT_TOOL_NAMES.has(entry.metadata.name);
  // A saved web result starts with the marking, so a later Read of any range stays marked.
  const content = markedWebResult
    ? savedUntrustedWebText(entry.metadata.name, stringifyModelContentForSerialization(modelContent))
    : stringifyModelContentForSerialization(modelContent);
  if (isEmptyModelContent(modelContent)) {
    // Bash The empty output also requires general positioning, avoiding the model from successfully misleading the silence as the result of the missing tool.
    const emptyContent = `(${entry.metadata.name} completed with no output)`;
    return {
      content: emptyContent,
      modelContent: emptyContent,
      originalBytes: Buffer.byteLength(content, "utf8"),
      returnedBytes: Buffer.byteLength(emptyContent, "utf8"),
      truncated: false,
      budgetStrategy: effectiveBudget.strategy,
    };
  }

  // The saved file holds the model-visible text; a tool that formats its output for the model
  // (Bash, Grep) saves plain text that Read pages by line.
  const contentType =
    entry.resultArtifactContentType ??
    (typeof output === "string" || (entry.formatModelContent && typeof modelContent === "string")
      ? "text/plain"
      : "application/json");
  const originalBytes = Buffer.byteLength(content, "utf8");
  // Part of provider contract by JS Number of characters; retain the existing tools UTF-8
  // byte budget, Only allow the instrument to express the character’s convergence to add this persistent judgment.
  const exceedsCharacterBudget =
    entry.maxModelChars !== undefined && content.length > entry.maxModelChars;
  const maxModelBytes = Math.max(
    0,
    Math.min(
      effectiveBudget.maxModelBytes,
      effectiveBudget.maxInlineBytes,
      modelLimitBytes ?? Number.POSITIVE_INFINITY,
    ),
  );
  const wholeOutput = await serializeWholeOutputFile({
    deps,
    signal,
    entry,
    output,
    previewChars,
    maxModelBytes,
    budgetStrategy: effectiveBudget.strategy,
    format: (args) =>
      formatPersistedOutputContent({ ...args, entry, output, previewChars, includeReadToolOutputHint }),
    toText: stringifyModelContentForSerialization,
  });
  if (wholeOutput) return wholeOutput;
  const artifactPath = findArtifactPath(output);
  const shouldPersistArtifact =
    (originalBytes > maxModelBytes || exceedsCharacterBudget) &&
    effectiveBudget.artifact?.enabled === true &&
    effectiveBudget.strategy === "artifact";
  const artifact = shouldPersistArtifact
    ? await tryWriteToolArtifact(
        deps,
        content,
        contentType,
        entry,
        effectiveBudget,
        traceContext,
        toolCallId,
        signal,
      )
    : undefined;
  const resolvedArtifactPath = artifact?.path ?? artifact?.uri ?? artifactPath;

  if (
    (originalBytes <= maxModelBytes && !exceedsCharacterBudget) ||
    // with character value provider The text must be retained in the original text when the persistence fails;
    // No more to fall into general resultBudget Cut and inject another set of tips.
    (exceedsCharacterBudget && shouldPersistArtifact && artifact === undefined)
  ) {
    const uiContent = entry.formatUiContent ? entry.formatUiContent(output) : content;
    return {
      content: uiContent,
      modelContent,
      originalBytes,
      returnedBytes: originalBytes,
      truncated: false,
      budgetStrategy: effectiveBudget.strategy,
      artifactPath: resolvedArtifactPath,
    };
  }

  if (effectiveBudget.strategy === "artifact" && effectiveBudget.artifact?.enabled === true) {
    if (artifact && resolvedArtifactPath) {
      // The saved file holds exactly `content`; its hash binds ReadToolOutput to it.
      const sha256 = sha256Hex(content);
      if (artifact.path) deps.toolOutputIndex?.register(sha256, artifact.path);
      const render = (criticalChars: number): RenderedEnvelope => {
        const reductionSink: PersistedOutputReductionSink = {};
        const modelVisible = formatPersistedOutputContent({
          content,
          entry,
          originalBytes,
          output,
          persistedPath: resolvedArtifactPath,
          previewChars,
          criticalChars,
          ...(artifact.path ? { sha256 } : {}),
          reductionSink,
          includeReadToolOutputHint,
        });
        return { modelVisible, reductionSink, text: stringifyModelContentForSerialization(modelVisible) };
      };
      const rendered = renderWithinBudget(render, previewChars, maxModelBytes);
      const persistedOutputContent = rendered.modelVisible;
      const persistedContent = rendered.text;
      return {
        ...reductionMetadata(rendered, content),
        content: persistedContent,
        modelContent: keepMediaBlocks(persistedOutputContent, modelContent),
        originalBytes,
        returnedBytes: Buffer.byteLength(persistedContent, "utf8"),
        truncated: true,
        budgetStrategy: effectiveBudget.strategy,
        artifactPath: resolvedArtifactPath,
      };
    }
  }

  const artifactHint = resolvedArtifactPath ? `artifactPath=${resolvedArtifactPath}, ` : "";
  const suffix = `\n\n[Tool output truncated by resultBudget: ${artifactHint}originalBytes=${originalBytes}, maxModelBytes=${maxModelBytes}, strategy=${effectiveBudget.strategy}]`;
  const truncatedContent = fitContentWithSuffix(
    content,
    maxModelBytes,
    suffix,
    effectiveBudget.preview?.direction ?? "head",
  );

  return {
    content: truncatedContent,
    modelContent: keepMediaBlocks(truncatedContent, modelContent),
    originalBytes,
    returnedBytes: Buffer.byteLength(truncatedContent, "utf8"),
    truncated: true,
    budgetStrategy: effectiveBudget.strategy,
    artifactPath: resolvedArtifactPath,
  };
}

export function appendHookAdditionalContexts(
  serialization: ToolResultSerialization,
  additionalContexts: string[],
  entry: ToolEntry,
): ToolResultSerialization {
  if (additionalContexts.length === 0) return serialization;
  const hookContext = formatHookAdditionalContexts(additionalContexts);
  const suffix = `\n\n${hookContext}`;
  const maxModelBytes = resolveMaxModelBytes(entry);
  const previewDirection = entry.resultBudget?.preview?.direction ?? "head";
  const artifactPreview = isPersistedArtifactPreview(serialization);
  const contentProjection = artifactPreview
    ? appendHookToPersistedArtifactPreview(serialization.content, suffix, maxModelBytes)
    : appendHookToStringContent(serialization.content, suffix, maxModelBytes, previewDirection);

  return {
    ...serialization,
    content: contentProjection.content,
    modelContent: projectHookAugmentedModelContent({
      artifactPreview,
      contentProjection,
      hookContext,
      maxModelBytes,
      modelContent: serialization.modelContent ?? serialization.content,
      previewDirection,
      suffix,
    }),
    returnedBytes: Buffer.byteLength(contentProjection.content, "utf8"),
    truncated: serialization.truncated || contentProjection.truncated,
  };
}

function resolveMaxModelBytes(entry: ToolEntry): number {
  const budget = entry.resultBudget ?? DEFAULT_RESULT_BUDGET;
  return Math.max(0, Math.min(budget.maxModelBytes, budget.maxInlineBytes));
}

async function tryWriteToolArtifact(
  deps: ToolExecutorDeps,
  content: string,
  contentType: string,
  entry: ToolEntry,
  budget: ToolResultBudget,
  traceContext: TraceContext,
  toolCallId: string,
  signal: AbortSignal,
): Promise<{ path?: string; uri: string } | undefined> {
  if (!deps.artifactStore) {
    return undefined;
  }

  try {
    return await deps.artifactStore.writeToolResultArtifact(
      {
        sessionId: deps.sessionId,
        turnId: traceContext.turnId ?? deps.turnId,
        toolCallId,
        toolName: entry.metadata.name,
        content,
        contentType,
        retention: budget.artifact?.retention ?? "session",
        trace: traceContext,
        // The model is told this file's path and reads it with Read (specs/encrypted-storage.md).
        readByPath: true,
      },
      { signal },
    );
  } catch {
    // When interacting with the main model, artifact Write failure should not make a successful tool call becoming failure.
    // Return to Unity resultBudget Cut the route, keep the tool results visible and avoid the original big output input model.
    return undefined;
  }
}

function formatPersistedOutputContent(input: {
  content: string;
  entry: ToolEntry;
  originalBytes: number;
  output: unknown;
  persistedPath: string;
  previewChars: number;
  criticalChars: number;
  sha256?: string;
  reductionSink: PersistedOutputReductionSink;
  includeReadToolOutputHint?: boolean;
}): ModelMessageContent {
  const shared = {
    content: input.content,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    previewChars: input.previewChars,
    criticalChars: input.criticalChars,
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
    reductionSink: input.reductionSink,
    ...(input.includeReadToolOutputHint === undefined
      ? {}
      : { includeReadToolOutputHint: input.includeReadToolOutputHint }),
  };
  const projected = input.entry.formatPersistedModelContent?.({ ...shared, output: input.output });
  if (projected !== undefined) return projected;

  return formatGenericPersistedOutputContent(shared);
}

/**
 * The budget limits a result's text. Images and other media blocks (a Computer Use screenshot) are
 * not text and are kept when the text is shortened or saved to a file.
 */
function keepMediaBlocks(shortened: ModelMessageContent, original: ModelMessageContent): ModelMessageContent {
  if (typeof original === "string") return shortened;
  const media = original.filter((block) => block.type !== "text");
  if (media.length === 0) return shortened;
  if (typeof shortened !== "string") {
    return shortened.some((block) => block.type !== "text") ? shortened : [...shortened, ...media];
  }
  return [{ type: "text", text: shortened }, ...media];
}

function isEmptyModelContent(content: ModelMessageContent): boolean {
  if (typeof content === "string") return content.trim() === "";
  if (content.length === 0) return true;
  return content.every((block) => {
    if (block.type !== "text") return false;
    return typeof block.text !== "string" || block.text.trim() === "";
  });
}

/**
 * Marks web tool results, and a Read of a file that holds a saved web result, for a workflow
 * actor (specs/dynamic-workflows.md, "Untrusted web content").
 */
async function markForWorkflowActor(
  deps: ToolExecutorDeps,
  entry: ToolEntry,
  output: unknown,
  formatted: ModelMessageContent,
  signal: AbortSignal,
): Promise<ModelMessageContent> {
  if (entry.metadata.name !== "Read") return markUntrustedWebContent(entry.metadata.name, formatted);
  if (!deps.fileSystemPort || !isRecord(output) || output.type !== "text") return formatted;
  if (typeof output.filePath !== "string") return formatted;
  return (await isSavedUntrustedWebContent(deps.fileSystemPort, output.filePath, signal))
    ? markSavedUntrustedWebContent(formatted)
    : formatted;
}

function stringifyOutputForModel(output: unknown, entry: ToolEntry): ModelMessageContent {
  if (entry.formatModelContent) return entry.formatModelContent(output);
  if (typeof output === "string") return output;
  if (output === undefined) return "";

  try {
    return JSON.stringify(output) ?? "";
  } catch {
    return String(output);
  }
}

function stringifyModelContentForSerialization(content: ModelMessageContent): string {
  return typeof content === "string" ? content : modelMessageContentToText(content);
}

function isPersistedArtifactPreview(serialization: ToolResultSerialization): boolean {
  return (
    serialization.budgetStrategy === "artifact" &&
    serialization.truncated &&
    typeof serialization.artifactPath === "string" &&
    serialization.artifactPath.length > 0 &&
    isPersistedOutputContent(serialization.content)
  );
}

function findArtifactPath(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  for (const key of ["persistedOutputPath", "rawOutputPath", "artifactPath", "outputPath"]) {
    const value = output[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}
