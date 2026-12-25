// ============================================================
// ReadToolOutput: exact original of a reduced tool output, bound to its hash
// (specs/local-model-agent-aids.md "Exact original by hash")
// ============================================================
// A spilled tool result names the SHA-256 of its saved file. ReadToolOutput finds that file only
// through records the runtime wrote itself (this process's index, then the persisted tool-part
// metadata of this session), never through paths in tool output text, and returns its content only
// while the file still hashes to the requested value.

import { createHash } from "node:crypto";
import {
  READ_TOOL_OUTPUT_TOOL_NAME,
  ReadToolOutputInputJsonSchema,
  ReadToolOutputInputSchema,
  ReadToolOutputOutputJsonSchema,
  ReadToolOutputOutputSchema,
  type ModelMessageContent,
  type ReadToolOutputOutput,
} from "@orvlet/contracts";
import { resolveModelToolResultLimitBytes } from "./executor/result-serialization-limits.js";
import { streamFileLines, type StreamedFileFacts } from "./content-reduction/stream.js";
import type { ToolEntry, ToolHandler } from "./types.js";

export { READ_TOOL_OUTPUT_TOOL_NAME };

const READ_TOOL_OUTPUT_TIMEOUT_MS = 30_000;
/** The largest range returned when the model's window is unknown. */
const READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES = 100_000;
/** Room for the header line around the returned text. */
const READ_TOOL_OUTPUT_HEADER_BYTES = 400;

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Saved outputs of this runtime, by the hash of their content. */
export interface ToolOutputRecord {
  path: string;
  outputSanitized?: true;
  outputSanitizationGeneration?: string;
}

export class ToolOutputIndex {
  private readonly records = new Map<string, Readonly<ToolOutputRecord>>();

  register(sha256: string, path: string, provenance?: Omit<ToolOutputRecord, "path">): void {
    this.records.set(sha256, Object.freeze({ path,
      ...(provenance?.outputSanitized ? { outputSanitized: true as const } : {}),
      ...(provenance?.outputSanitizationGeneration !== undefined
        ? { outputSanitizationGeneration: provenance.outputSanitizationGeneration } : {}),
    }));
  }

  get(sha256: string): string | undefined {
    return this.records.get(sha256)?.path;
  }

  getRecord(sha256: string): Readonly<ToolOutputRecord> | undefined {
    return this.records.get(sha256);
  }
}

/** Finds the saved file of a hash from runtime-written records; undefined when none names it. */
export type ToolOutputLocator = (sha256: string) => Promise<string | undefined>;

export class ToolOutputRetrievalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolOutputRetrievalError";
  }
}

function createReadToolOutputHandler(locate: ToolOutputLocator): ToolHandler {
  return async (input, context) => {
    const parsed = ReadToolOutputInputSchema.parse(input);
    const path = await locate(parsed.sha256);
    if (!path) {
      throw new ToolOutputRetrievalError(
        `No saved tool output of this session has sha256 ${parsed.sha256}.`,
      );
    }
    const limit =
      (resolveModelToolResultLimitBytes(context.model?.properties.contextWindow) ??
        READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES) - READ_TOOL_OUTPUT_HEADER_BYTES;
    const whole = parsed.start_line === undefined && parsed.end_line === undefined;
    // One streaming pass re-hashes the file and keeps only the requested lines, so an output of
    // any size is verified and served without holding it (specs/local-model-agent-aids.md).
    const wanted = { from: whole ? 1 : (parsed.start_line ?? 1), to: whole ? Number.POSITIVE_INFINITY : (parsed.end_line ?? Number.POSITIVE_INFINITY) };
    const kept: string[] = [];
    let keptBytes = 0;
    let keptLines = 0;
    let overflow = false;
    let facts: StreamedFileFacts;
    try {
      facts = await streamFileLines(
        path,
        (text, lineNumber) => {
          if (lineNumber < wanted.from || lineNumber > wanted.to) return;
          keptLines += 1;
          keptBytes += Buffer.byteLength(text, "utf8") + 1;
          if (overflow || keptBytes > limit + 1) {
            overflow = true;
            return;
          }
          kept.push(text);
        },
        context.abortSignal,
      );
    } catch (error) {
      context.abortSignal.throwIfAborted();
      throw new ToolOutputRetrievalError(
        `The saved tool output for sha256 ${parsed.sha256} can no longer be read (${(error as NodeJS.ErrnoException).code ?? "read failed"}).`,
      );
    }
    if (facts.sha256 !== parsed.sha256) {
      throw new ToolOutputRetrievalError(
        `The saved tool output changed since it was recorded: it now hashes to ${facts.sha256}, not ${parsed.sha256}. Nothing was returned.`,
      );
    }
    const totalLines = facts.totalLines;
    const startLine = whole ? (totalLines === 0 ? 0 : 1) : wanted.from;
    const endLine = whole ? totalLines : Math.min(wanted.to, totalLines);
    if (!whole && (startLine > totalLines || endLine < startLine)) {
      throw new ToolOutputRetrievalError(
        `Lines ${startLine}-${parsed.end_line ?? "end"} are outside this output (${totalLines} lines).`,
      );
    }
    // Whole: exactly the file, trailing newlines included; a range: its lines joined by "\n".
    const bytes = whole ? facts.bytes : keptBytes - 1;
    if (overflow || bytes > limit) {
      // Exact or nothing: a range that would be cut is refused with a size that fits.
      const span = Math.max(1, endLine - startLine + 1);
      const fitting = Math.max(1, Math.floor((limit / Math.max(bytes, 1)) * Math.min(span, keptLines || span)));
      throw new ToolOutputRetrievalError(
        `Lines ${startLine}-${endLine} are ${overflow ? "more than " : ""}${bytes} bytes, more than the ${limit} bytes one result may use. Request at most about ${fitting} lines at a time (start_line, end_line).`,
      );
    }
    const text = whole ? kept.join("\n") : kept.slice(0, endLine - startLine + 1).join("\n");
    return {
      sha256: parsed.sha256,
      path,
      totalLines,
      startLine,
      endLine,
      content: text,
    } satisfies ReadToolOutputOutput;
  };
}

export function formatReadToolOutputModelContent(output: unknown): ModelMessageContent {
  const parsed = ReadToolOutputOutputSchema.safeParse(output);
  if (!parsed.success) return "ReadToolOutput returned an invalid result.";
  const { sha256, totalLines, startLine, endLine, content } = parsed.data;
  return `Exact lines ${startLine}-${endLine} of ${totalLines} from tool output sha256 ${sha256} (hash verified):\n${content}`;
}

export const READ_TOOL_OUTPUT_DESCRIPTION =
  "Returns the exact original of a large tool output that was shown reduced, by the sha256 it names: all of it, or lines start_line to end_line. It refuses when the saved file changed or the range is too large for one result.";

/** One entry per runtime: `locate` reads that runtime's own records of saved outputs. */
export function createReadToolOutputToolEntry(locate: ToolOutputLocator): ToolEntry {
  return {
    capability: "Read the exact saved original of a reduced tool output",
    metadata: {
      name: READ_TOOL_OUTPUT_TOOL_NAME,
      description: READ_TOOL_OUTPUT_DESCRIPTION,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: READ_TOOL_OUTPUT_TIMEOUT_MS,
      maxOutputBytes: READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: createReadToolOutputHandler(locate),
    inputSchema: ReadToolOutputInputJsonSchema,
    outputSchema: ReadToolOutputOutputJsonSchema,
    runtimeInputSchema: ReadToolOutputInputSchema,
    runtimeOutputSchema: ReadToolOutputOutputSchema,
    formatModelContent: formatReadToolOutputModelContent,
    permission: {
      permission: "toolOutput.read",
      reason: "ReadToolOutput only reads tool output this session saved",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    // The handler refuses ranges over the model's budget, so the result is never cut.
    resultBudget: {
      maxInlineBytes: READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES + READ_TOOL_OUTPUT_HEADER_BYTES,
      maxModelBytes: READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES + READ_TOOL_OUTPUT_HEADER_BYTES,
      strategy: "truncate",
      preview: { maxBytes: READ_TOOL_OUTPUT_DEFAULT_MAX_BYTES, direction: "head" },
    },
    timeout: {
      kind: "timed",
      defaultMs: READ_TOOL_OUTPUT_TIMEOUT_MS,
      maxMs: READ_TOOL_OUTPUT_TIMEOUT_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "ReadToolOutput reads one saved file",
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}
