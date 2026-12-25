import { readFile, stat } from "node:fs/promises";
import type { ModelMessageContent } from "@orvlet/contracts";
import {
  isBashSanitizedOutputPath,
  verifyBashSanitizedOutputReceipt,
} from "@orvlet/shared/bash-sanitized-output";
import {
  formatStreamedOutputEnvelope,
  streamedTokenEstimate,
  type PersistedOutputReductionSink,
} from "../result-persistence-format.js";
import { scanOutputFile } from "../content-reduction/stream.js";
import { sha256Hex } from "../tool-output-retrieval.js";
import { estimateTokens } from "../../context/utils.js";
import type { ToolEntry, ToolResultSerialization, ToolWholeOutputFile } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

/** Larger saved outputs are read as a stream: hashed whole, with a bounded log view. */
export const WHOLE_OUTPUT_REDUCTION_MAX_BYTES = 16 * 1024 * 1024;

export interface RenderedEnvelope {
  modelVisible: ModelMessageContent;
  reductionSink: PersistedOutputReductionSink;
  text: string;
}

/**
 * Critical lines may use 60% of the result budget; if the envelope still exceeds the budget
 * (multi-byte text, long notes), it is rendered again with a smaller critical share, and at last
 * with the excerpt budget only. Lines that do not fit are named by line number.
 */
export function renderWithinBudget(
  render: (criticalChars: number) => RenderedEnvelope,
  previewChars: number,
  maxModelBytes: number,
): RenderedEnvelope {
  for (const share of [0.6, 0.45, 0.3]) {
    const attempt = render(Math.max(previewChars, Math.floor(maxModelBytes * share)));
    if (Buffer.byteLength(attempt.text, "utf8") <= maxModelBytes) return attempt;
  }
  return render(previewChars);
}

/** Token accounting of a reduced result, from the sink the envelope formatter filled. */
export function reductionMetadata(
  rendered: RenderedEnvelope,
  original: string,
): Pick<ToolResultSerialization, "reduction"> {
  const reduction = rendered.reductionSink.reduction;
  if (!reduction) return {};
  return {
    reduction: {
      ...reduction,
      originalTokens: estimateTokens(original),
      reducedTokens: estimateTokens(rendered.text),
    },
  };
}

/**
 * A tool that saved its complete output itself (Bash beyond its inline limit) gets the same
 * reduced view and hash as output the executor saves: the view is made from the whole file, and
 * the hash binds ReadToolOutput to that file. Returns undefined to keep the tool's own excerpt
 * (no such file, the file is not complete, too large, or unreadable).
 */
interface WholeOutputInput {
  deps: ToolExecutorDeps;
  signal?: AbortSignal;
  entry: ToolEntry;
  output: unknown;
  previewChars: number;
  maxModelBytes: number;
  budgetStrategy: ToolResultSerialization["budgetStrategy"];
  format: (args: {
    content: string;
    originalBytes: number;
    persistedPath: string;
    criticalChars: number;
    sha256: string;
    reductionSink: PersistedOutputReductionSink;
  }) => ModelMessageContent;
  toText: (content: ModelMessageContent) => string;
}

export async function serializeWholeOutputFile(input: WholeOutputInput): Promise<ToolResultSerialization | undefined> {
  const declared = input.entry.wholeOutputFile?.(input.output);
  if (!declared) return undefined;
  // A masked Bash file is served only through the writer's retained receipt. A hash proves
  // identity, not sanitization, so this check precedes both reading and hashing.
  if (declared.safeOutputGeneration !== undefined || isBashSanitizedOutputPath(declared.path)) {
    const verified = await verifyBashSanitizedOutputReceipt({
      outputFile: declared.path,
      ...(declared.safeOutputGeneration
        ? { expectedGeneration: declared.safeOutputGeneration }
        : {}),
      readFile: (path) => readFile(path, "utf8"),
    });
    if (!verified) return undefined;
  }
  let content: string;
  let file: ToolWholeOutputFile & { bytes: number };
  try {
    const size = (await stat(declared.path)).size;
    if (size <= 0 || (declared.bytes !== undefined && size !== declared.bytes)) return undefined;
    file = { ...declared, bytes: size };
    if (file.bytes > WHOLE_OUTPUT_REDUCTION_MAX_BYTES) return await serializeStreamedOutputFile(input, file);
    content = await readFile(file.path, "utf8");
  } catch {
    return undefined;
  }
  const sha256 = sha256Hex(content);
  input.deps.toolOutputIndex?.register(sha256, file.path, {
    ...(declared.safeOutputGeneration !== undefined || isBashSanitizedOutputPath(file.path) ? { outputSanitized: true as const } : {}),
    ...(declared.safeOutputGeneration !== undefined ? { outputSanitizationGeneration: declared.safeOutputGeneration } : {}),
  });
  const surround = (view: string) => [file.before, view, file.after].filter(Boolean).join("\n");
  const rendered = renderWithinBudget(
    (criticalChars) => {
      const reductionSink: PersistedOutputReductionSink = {};
      const view = input.format({
        content,
        originalBytes: file.bytes,
        persistedPath: file.path,
        criticalChars,
        sha256,
        reductionSink,
      });
      const text = surround(input.toText(view));
      return { modelVisible: text, reductionSink, text };
    },
    input.previewChars,
    input.maxModelBytes,
  );
  const sanitized = declared.safeOutputGeneration !== undefined || isBashSanitizedOutputPath(file.path);
  return {
    ...reductionMetadata(rendered, content),
    content: rendered.text,
    modelContent: rendered.modelVisible,
    originalBytes: file.bytes,
    returnedBytes: Buffer.byteLength(rendered.text, "utf8"),
    truncated: true,
    budgetStrategy: input.budgetStrategy,
    artifactPath: file.path,
    ...(sanitized ? { outputSanitized: true as const } : {}),
    ...(declared.safeOutputGeneration
      ? { outputSanitizationGeneration: declared.safeOutputGeneration }
      : {}),
  };
}

/** One streaming pass over an output too large to hold: hash, line count and a bounded log view. */
async function serializeStreamedOutputFile(
  input: WholeOutputInput,
  file: ToolWholeOutputFile & { bytes: number },
): Promise<ToolResultSerialization | undefined> {
  const scan = await scanOutputFile(file.path, input.signal);
  if (scan.bytes !== file.bytes) return undefined;
  input.deps.toolOutputIndex?.register(scan.sha256, file.path, {
    ...(file.safeOutputGeneration !== undefined || isBashSanitizedOutputPath(file.path) ? { outputSanitized: true as const } : {}),
    ...(file.safeOutputGeneration !== undefined ? { outputSanitizationGeneration: file.safeOutputGeneration } : {}),
  });
  const rendered = renderWithinBudget(
    (criticalChars) => {
      const reductionSink: PersistedOutputReductionSink = {};
      const envelope = formatStreamedOutputEnvelope({
        scan,
        persistedPath: file.path,
        previewChars: input.previewChars,
        criticalChars,
        reductionSink,
      });
      const text = [file.before, envelope, file.after].filter(Boolean).join("\n");
      return { modelVisible: text, reductionSink, text };
    },
    input.previewChars,
    input.maxModelBytes,
  );
  const reduction = rendered.reductionSink.reduction;
  const sanitized = file.safeOutputGeneration !== undefined || isBashSanitizedOutputPath(file.path);
  return {
    ...(reduction
      ? { reduction: { ...reduction, originalTokens: streamedTokenEstimate(scan), reducedTokens: estimateTokens(rendered.text) } }
      : {}),
    content: rendered.text,
    modelContent: rendered.modelVisible,
    originalBytes: file.bytes,
    returnedBytes: Buffer.byteLength(rendered.text, "utf8"),
    truncated: true,
    budgetStrategy: input.budgetStrategy,
    artifactPath: file.path,
    ...(sanitized ? { outputSanitized: true as const } : {}),
    ...(file.safeOutputGeneration
      ? { outputSanitizationGeneration: file.safeOutputGeneration }
      : {}),
  };
}
