import { readFile, stat } from "node:fs/promises";
import {
  isBashSanitizedOutputPath,
  verifyBashSanitizedOutputReceipt,
} from "@orvlet/shared/bash-sanitized-output";
import {
  READ_IMAGE_MAX_DIMENSION,
  detectImageMediaType,
  isImageProcessorPortError,
  parseImageDataUrl,
  type ParsedImageDataUrl,
  type TraceContext,
} from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";

const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;

interface BashImageSource {
  artifactPath?: string;
  artifactSize?: number;
  inline: string;
  sanitizationGeneration?: string;
}

export async function prepareBashImageOutput(
  stdout: BashImageSource,
  context: ToolExecutionContext,
): Promise<{ stdout: string } | undefined> {
  const source = await readBashImageSource(stdout);
  const parsed = parseImageDataUrl(source);
  if (!parsed) return undefined;
  if (!context.imageProcessorPort) return { stdout: parsed.dataUrl };

  try {
    const resized = await context.imageProcessorPort.resizeToFit(
      {
        data: parsed.data,
        maxDimension: READ_IMAGE_MAX_DIMENSION,
        mediaType: parsed.mediaType,
        trace: createToolTrace(context),
      },
      { signal: context.abortSignal },
    );
    return {
      stdout: `data:${resized.mediaType};base64,${Buffer.from(resized.data).toString("base64")}`,
    };
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    if (shouldFallbackToOriginalImage(error)) {
      const fallback = fallbackValidImageDataUrl(parsed);
      if (fallback) return fallback;
    }
    // Bash The image output is best-effort Capacity: Unfunctionable image decoding back text when failing, avoiding the bad image block to provider.
    return undefined;
  }
}

async function readBashImageSource(stdout: BashImageSource): Promise<string> {
  if (!stdout.artifactPath) return stdout.inline;
  if (stdout.sanitizationGeneration !== undefined || isBashSanitizedOutputPath(stdout.artifactPath)) {
    const verified = await verifyBashSanitizedOutputReceipt({
      outputFile: stdout.artifactPath,
      ...(stdout.sanitizationGeneration ? { expectedGeneration: stdout.sanitizationGeneration } : {}),
      readFile: (path) => readFile(path, "utf8"),
    });
    if (!verified) return stdout.inline;
  }

  try {
    const size = stdout.artifactSize ?? (await stat(stdout.artifactPath)).size;
    if (size > MAX_IMAGE_FILE_BYTES) return stdout.inline;
    return await readFile(stdout.artifactPath, "utf8");
  } catch {
    // Image recognition is provider-visible to increase; artifact Returns in the absence of temporary documents inline Exit and retain Bash The original result.
    return stdout.inline;
  }
}

function fallbackValidImageDataUrl(input: ParsedImageDataUrl): { stdout: string } | undefined {
  const detected = detectImageMediaType(input.data);
  if (!detected || detected !== input.mediaType) return undefined;
  // The picture stdout has passed magic During the examination, resize Optimize the budget model
  // It is not possible to see the model because of optimization failure image block Down to the original data URI The text.
  return { stdout: input.dataUrl };
}

function shouldFallbackToOriginalImage(error: unknown): boolean {
  if (!isImageProcessorPortError(error)) return true;
  return error.code === "processing_failed";
}

function createToolTrace(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
    attributes: {
      toolCallId: context.toolCallId,
      toolName: "Bash",
    },
  } as unknown as TraceContext;
}
