import {
  BashOutputSchema,
  parseImageDataUrl,
  type BashOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import {
  formatPersistedOutputEnvelope,
  type PersistedOutputReductionSink,
} from "../result-persistence-format.js";
import type { ToolWholeOutputFile } from "../types.js";
import { isBashProviderErrorStatus } from "./bash-semantics.js";

const MODEL_RESULT_PREVIEW_CHARS = 2_000;
const ASSISTANT_BLOCKING_BUDGET_MS = 15_000;
const READ_TOOL_NAME = "Read";

export function formatBashModelContent(output: unknown): ModelMessageContent {
  const parsed = BashOutputSchema.safeParse(output);
  if (!parsed.success) return stringifyFallback(output);

  const result = parsed.data;
  if (Array.isArray(result.structuredContent) && result.structuredContent.length > 0) {
    return result.structuredContent as ModelMessageContent;
  }

  // Bash Failure returns to the result object; the model visible error result should be kept as pure text.
  if (isBashOutputProviderError(result)) {
    return formatProviderErrorContent(result);
  }

  const imageContent = maybeImageContent(result);
  if (imageContent) return imageContent;

  return formatTextContentForModel(result);
}

export function formatPersistedBashModelContent(input: {
  content: string;
  output: unknown;
  persistedPath: string;
  originalBytes: number;
  previewChars?: number;
  criticalChars?: number;
  sha256?: string;
  reductionSink?: PersistedOutputReductionSink;
}): ModelMessageContent | undefined {
  if (!BashOutputSchema.safeParse(input.output).success) return undefined;
  // Serializer has finished writing the Bash provider-visible content artifact;
  // Only a preview may appear here; do not fall back to the normal formatter and then append the full stderr/provider-error text back into the model output below.
  return formatBashPersistedOutputContent({
    content: input.content,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    ...(input.previewChars === undefined ? {} : { previewChars: input.previewChars }),
    ...(input.criticalChars === undefined ? {} : { criticalChars: input.criticalChars }),
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
    ...(input.reductionSink === undefined ? {} : { reductionSink: input.reductionSink }),
  });
}

/**
 * Stdout beyond the inline limit is saved whole by Bash; the executor reduces that file instead of
 * the inline excerpt. Exit code (on failure) comes before the view, stderr and notes after it.
 */
export function bashWholeOutputFile(output: unknown): ToolWholeOutputFile | undefined {
  const parsed = BashOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  const result = parsed.data;
  if (result.status === "backgrounded" || result.isImage || (result.structuredContent?.length ?? 0) > 0) return undefined;
  const path = result.stdoutPersistedOutputPath;
  const bytes = result.stdoutPersistedOutputSize;
  // The saved file must hold all of stdout (it is capped at a maximum size).
  if (!path || !result.stdoutTruncated || bytes === undefined || bytes !== result.stdoutBytes) return undefined;
  const after = [
    formatStderrForModel(result),
    result.staleReadFileStateHint?.trim() ?? "",
    result.ghRateLimitHint?.trim() ?? "",
    formatFileObservations(result),
  ]
    .filter(Boolean)
    .join("\n");
  return {
    path,
    bytes,
    ...(result.outputSanitized
      ? { safeOutputGeneration: result.outputSanitizationGeneration ?? "" }
      : {}),
    ...(isBashOutputProviderError(result) ? { before: `Exit code ${result.exitCode}` } : {}),
    ...(after ? { after } : {}),
  };
}

function formatProviderErrorContent(result: BashOutput): string {
  return [
    `Exit code ${result.exitCode}`,
    formatStdoutContentForModel(result),
    formatStderrForModel(result),
    formatBackgroundInfoForModel(result),
    result.staleReadFileStateHint?.trim() ?? "",
    result.ghRateLimitHint?.trim() ?? "",
    formatFileObservations(result),
  ]
    .filter(Boolean)
    .join("\n");
}

function formatTextContentForModel(result: BashOutput): string {
  return [
    formatStdoutContentForModel(result),
    formatStderrForModel(result),
    formatBackgroundInfoForModel(result),
    result.staleReadFileStateHint?.trim() ?? "",
    result.ghRateLimitHint?.trim() ?? "",
    formatFileObservations(result),
  ]
    .filter(Boolean)
    .join("\n");
}

function formatStdoutContentForModel(result: BashOutput): string {
  let processedStdout = formatStdoutForModel(result.stdout);
  const persistedOutputPath =
    result.status === "backgrounded"
      ? undefined
      : (result.persistedOutputPath ?? result.rawOutputPath);
  if (persistedOutputPath) {
    processedStdout = formatBashPersistedOutputContent({
      content: processedStdout,
      originalBytes: observedOutputBytes(result),
      persistedPath: persistedOutputPath,
    });
  }
  return processedStdout;
}

function stringifyFallback(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output) ?? String(output);
  } catch {
    return String(output);
  }
}

function formatStdoutForModel(stdout: string): string {
  if (!stdout) return "";
  return stdout.replace(/^(\s*\n)+/, "").trimEnd();
}

function formatStderrForModel(result: BashOutput): string {
  let message = result.stderr.trim();
  if (result.interrupted) {
    if (message) message += "\n";
    message += "<error>Command was aborted before completion</error>";
  }
  return message;
}

export function isBashOutputProviderError(output: unknown): boolean {
  if (!isRecord(output)) return false;
  return isBashProviderErrorStatus(output);
}

function formatBackgroundInfoForModel(result: BashOutput): string {
  if (!result.backgroundTaskId) return "";
  const outputText = formatBackgroundOutputPaths(result);
  if (result.assistantAutoBackgrounded) {
    return `Command exceeded the assistant-mode blocking budget (${ASSISTANT_BLOCKING_BUDGET_MS / 1000}s) and was moved to the background with ID: ${result.backgroundTaskId}. It is still running \u2014 you will be notified when it completes.${outputText} In assistant mode, delegate long-running work to a subagent or use run_in_background to keep this conversation responsive.`;
  }
  if (result.backgroundedByUser) {
    return `Command was manually backgrounded by user with ID: ${result.backgroundTaskId}.${stripTrailingPeriod(outputText)}`;
  }
  const readHint = outputText
    ? ` To check interim output, use ${READ_TOOL_NAME} on that file path.`
    : "";
  return `Command running in background with ID: ${result.backgroundTaskId}.${outputText} You will be notified when it completes.${readHint}`;
}

function formatBackgroundOutputPaths(result: BashOutput): string {
  // Bash of stdout/stderr It has been written directly into a single output file, continue to add stdout/stderr legacy path
  // It will allow the model to see double-roads information that is not consistent with a single output file.
  const outputPath =
    result.rawOutputPath ??
    result.persistedOutputPath ??
    result.stdoutPersistedOutputPath ??
    result.stderrPersistedOutputPath;
  return outputPath ? ` Output is being written to: ${outputPath}.` : "";
}

function stripTrailingPeriod(value: string): string {
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

function observedOutputBytes(result: BashOutput): number {
  if (typeof result.persistedOutputSize === "number") return result.persistedOutputSize;
  if (
    typeof result.stdoutPersistedOutputSize === "number" ||
    typeof result.stderrPersistedOutputSize === "number"
  ) {
    return (result.stdoutPersistedOutputSize ?? 0) + (result.stderrPersistedOutputSize ?? 0);
  }
  return (
    (result.stdoutBytes ?? Buffer.byteLength(result.stdout, "utf8")) +
    (result.stderrBytes ?? Buffer.byteLength(result.stderr, "utf8"))
  );
}

function formatBashPersistedOutputContent(input: {
  content: string;
  originalBytes: number;
  persistedPath: string;
  previewChars?: number;
  criticalChars?: number;
  sha256?: string;
  reductionSink?: PersistedOutputReductionSink;
}): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatBashOutputByteSize,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    previewChars: Math.min(input.previewChars ?? MODEL_RESULT_PREVIEW_CHARS, MODEL_RESULT_PREVIEW_CHARS),
    ...(input.criticalChars === undefined ? {} : { criticalChars: input.criticalChars }),
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
    ...(input.reductionSink === undefined ? {} : { reductionSink: input.reductionSink }),
  });
}

function formatBashOutputByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 bytes";
  const kb = bytes / 1024;
  if (kb < 1) return `${bytes} bytes`;
  if (kb < 1024) return `${trimUnit(kb)}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${trimUnit(mb)}MB`;
  return `${trimUnit(mb / 1024)}GB`;
}

function trimUnit(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

function maybeImageContent(result: BashOutput): ModelMessageContent | undefined {
  if (!result.isImage) return undefined;
  const parsed = parseImageDataUrl(result.stdout, { allowWhitespace: true });
  if (!parsed) return undefined;
  return [
    {
      type: "image",
      mediaType: parsed.mediaType,
      dataUrl: parsed.dataUrl,
    },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatFileObservations(result: BashOutput): string {
  const observed = result.fileObservations;
  if (!observed) return "";
  const lines: string[] = [];
  if (observed.files.length) {
    lines.push("File observations during this command (not exclusive authorship; other processes may have edited these files):",
      ...observed.files.map((file) => `${file.path}: ${file.status}${file.reason ? ` — ${file.reason}` : ""}${file.patch ? `\n${file.patch}` : ""}${file.truncated ? "\n[Diff truncated]" : ""}`));
  }
  const discovered = observed.discovered;
  if (discovered?.status === "unavailable" && discovered.reason) {
    lines.push(`Changed files during this command: not listed (${discovered.reason})`);
  } else if (discovered?.status === "ok" && discovered.files.length) {
    // Names only, from Git status metadata; no file content was read.
    lines.push("Changed files during this command (Git status, names only; other processes may also have written them):",
      ...discovered.files.map((file) => `${file.change}: ${file.path}`),
      ...(discovered.truncated ? ["[More changed files not listed]"] : []));
  }
  return lines.join("\n");
}
