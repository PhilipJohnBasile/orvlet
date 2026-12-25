// ============================================================
// Format after edits: runs the project's formatter after Edit/Write (specs/auto-format.md)
// ============================================================

import { isAbsolute, relative, resolve } from "node:path";
import type {
  ExecutionResult,
  FormatterCommand,
  FormatterPort,
  ModelMessageContent,
  TraceContext,
} from "@orvlet/contracts";
import {
  findLatestReadFileState,
  normalizeReadFileStateMtimeMs,
  readFileStateContentMatches,
  setReadFileStateEntry,
} from "../read-file-state.js";
import { createReadFileStateMetadataFromEntry } from "../read-file-state-metadata.js";
import type { ToolEntry, ToolExecutionContext } from "../types.js";
import { privateStateGuardFor, resolveBashSandboxEnforcement, resolveCommandSandboxState } from "./bash-command-sandbox.js";

export const AUTO_FORMAT_TIMEOUT_MS = 10_000;
const AUTO_FORMAT_OUTPUT_BYTES = 8 * 1024;
const REASON_MAX_CHARS = 300;

/**
 * Wraps a file-writing tool. The output object, display and approvals are unchanged; only the
 * model-visible text gains one line. With the setting off this adds one cached settings read.
 */
export function withAutoFormatAfterEdit(
  entry: ToolEntry,
  port: FormatterPort,
  timeoutMs = AUTO_FORMAT_TIMEOUT_MS,
): ToolEntry {
  const lines = new WeakMap<object, string>();
  const formatBase = (output: unknown): ModelMessageContent =>
    entry.formatModelContent ? entry.formatModelContent(output) : JSON.stringify(output);
  return {
    ...entry,
    handler: async (input, context) => {
      const output = await entry.handler(input, context);
      if (!isRecord(output) || output.result === false || typeof output.filePath !== "string") {
        return output;
      }
      const line = await formatAfterEdit(port, context, output.filePath, entry.metadata.name, timeoutMs);
      if (line) lines.set(output, line);
      return output;
    },
    formatModelContent: (output) => {
      const base = formatBase(output);
      const line = isRecord(output) ? lines.get(output) : undefined;
      if (!line) return base;
      return typeof base === "string" ? `${base}\n\n${line}` : [...base, { type: "text", text: line }];
    },
  };
}

export async function formatAfterEdit(
  port: FormatterPort,
  context: ToolExecutionContext,
  filePath: string,
  toolName: string,
  timeoutMs = AUTO_FORMAT_TIMEOUT_MS,
): Promise<string | undefined> {
  const executionPort = context.executionPort;
  const fileSystem = context.fileSystemPort;
  if (!executionPort || !fileSystem) return undefined;
  const absolutePath = isAbsolute(filePath) ? filePath : resolve(context.workingDirectory, filePath);
  const rel = relative(resolve(context.workspaceRoot), absolutePath);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const workspace = {
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  };
  let command: FormatterCommand | undefined;
  try {
    if (!(await port.autoFormatEnabled(workspace))) return undefined;
    command = await port.resolveFormatter(workspace, absolutePath);
  } catch {
    return undefined;
  }
  if (!command) return undefined;

  const before = findLatestReadFileState(context.readFileState, absolutePath);
  let result: ExecutionResult;
  try {
    const sandboxState = await resolveCommandSandboxState(context);
    const enforcement = resolveBashSandboxEnforcement({}, context, sandboxState);
    result = await executionPort.run(
      {
        command: { mode: "argv", file: command.file, args: command.args },
        cwd: command.cwd,
        timeoutMs,
        outputLimit: { maxInlineBytes: AUTO_FORMAT_OUTPUT_BYTES, maxBufferBytes: AUTO_FORMAT_OUTPUT_BYTES },
        sandbox: {
          enabled: true,
          // Project formatters (node_modules/.bin) run under the private-state guard too.
          ...(privateStateGuardFor(sandboxState) ? { privateStateGuard: true } : {}),
          // No network proxy for a formatter: an allowlist becomes "no network".
          ...(enforcement
            ? {
                enforcement:
                  enforcement.network === "allowlist" ? { ...enforcement, network: "off" as const } : enforcement,
              }
            : {}),
        },
        trace: {
          traceId: context.traceId,
          spanId: context.spanId,
          sessionId: context.sessionId,
          attributes: { toolCallId: context.toolCallId, toolName: `${toolName}:format` },
        } as unknown as TraceContext,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    return failureLine(command.formatter, error instanceof Error ? error.message : String(error));
  }

  if (result.status === "timed_out") {
    return failureLine(command.formatter, `timed out after ${Math.round(timeoutMs / 1000)} seconds`);
  }
  if (result.status !== "completed" || (result.exitCode ?? 0) !== 0) {
    return failureLine(command.formatter, describeFailure(result));
  }

  try {
    const after = await fileSystem.readTextFile({ path: absolutePath });
    // Some formatters rewrite an unchanged file; the new revision is recorded either way.
    updateReadFileState(context, absolutePath, after.content, after.revision, toolName);
    if (before && readFileStateContentMatches(before, after.content)) {
      return `${command.formatter} found nothing to change.`;
    }
    return `Formatted with ${command.formatter}. The file changed; read it before editing the same lines again.`;
  } catch (error) {
    return failureLine(command.formatter, error instanceof Error ? error.message : String(error));
  }
}

function updateReadFileState(
  context: ToolExecutionContext,
  filePath: string,
  content: string,
  revision: { id?: string; mtimeMs?: number; sizeBytes?: number } | undefined,
  toolName: string,
): void {
  if (!context.readFileState) return;
  const entry = setReadFileStateEntry(context.readFileState, {
    path: filePath,
    content,
    offset: undefined,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(),
    sourceTool: toolName === "Write" ? "Write" : "Edit",
    revisionId: revision?.id,
    mtimeMs: normalizeReadFileStateMtimeMs(revision?.mtimeMs),
    sizeBytes: revision?.sizeBytes ?? Buffer.byteLength(content, "utf8"),
  });
  if (context.recordReadFileStateMetadata) {
    const metadata = createReadFileStateMetadataFromEntry({
      completedAt: entry.readAt,
      entry,
      readFileState: context.readFileState,
      toolName: entry.sourceTool === "Read" || entry.sourceTool === "Write" ? entry.sourceTool : "Edit",
    });
    if (metadata) context.recordReadFileStateMetadata(metadata);
  }
}

function describeFailure(result: ExecutionResult): string {
  if (result.error?.message && result.status !== "failed") return result.error.message;
  const text = `${result.stderr.text}\n${result.stdout.text}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (text) return text;
  return result.exitCode === undefined ? result.status : `exit code ${result.exitCode}`;
}

function failureLine(formatter: string, reason: string): string {
  const trimmed = reason.replace(/\s+/gu, " ").trim();
  const short = trimmed.length > REASON_MAX_CHARS ? `${trimmed.slice(0, REASON_MAX_CHARS - 1)}…` : trimmed;
  return `${formatter} did not format the file (${short}). The edit itself was saved.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
