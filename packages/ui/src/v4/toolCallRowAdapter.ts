// v4 ToolCallRow → adapts to the previous ToolCallBlocks entry form (TaskChatToolCallTreeNode).
// Pure function: ToolCallBlock and its renderers (execute/read/edit/...) consume the old Orvlet Agent's
// TaskChatToolCall form; a v4 row is self-contained, its fields can be rendered directly with no need to look at other rows.
import { buildOrvletStreamingToolInputPreview } from "@orvlet/shared";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import { normalizeWrappedErrorText } from "@/lib/toolError.js";

// v4 status → previous ChatToolCall.status (mapToolStatus input vocabulary:
// pending/in_progress/completed/failed/stopped).
// pendingApproval counts as pending: the approval entry has already been decided and is shown as executing.
const STATUS_MAP: Record<ToolCallRow["status"], string> = {
  inputStreaming: "pending",
  pendingApproval: "pending",
  running: "in_progress",
  success: "completed",
  error: "failed",
  cancelled: "stopped",
};

interface ResolvedToolInputPreview {
  input: unknown;
  inputPreviewComplete?: boolean;
  streamingRawInputLength?: number;
}

function isEmptyPlainRecord(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

/** When input is missing, use v4 inputText to restore a full or partially streamed tool-argument preview. */
function resolveToolInputPreview(row: ToolCallRow): ResolvedToolInputPreview {
  if (row.input !== undefined) {
    return {
      input: row.input,
      inputPreviewComplete: true,
      ...(row.inputText.length > 0 ? { streamingRawInputLength: row.inputText.length } : {}),
    };
  }
  if (!row.inputText) {
    return { input: undefined };
  }
  const preview = buildOrvletStreamingToolInputPreview(row.inputText);
  return {
    input: isEmptyPlainRecord(preview.input) ? undefined : preview.input,
    inputPreviewComplete: preview.complete,
    streamingRawInputLength: row.inputText.length,
  };
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveV4ToolErrorText(row: ToolCallRow): string | undefined {
  if (row.status !== "error") {
    return undefined;
  }

  const directMessage = readNonEmptyString(row.error?.message);
  if (directMessage) {
    return directMessage;
  }

  const outputText = readNonEmptyString(row.output?.text);
  if (outputText) {
    return normalizeWrappedErrorText(outputText);
  }

  return readNonEmptyString(row.error?.code);
}

export function toolCallRowToLegacyNode(row: ToolCallRow): TaskChatToolCallTreeNode {
  const legacyStatus = STATUS_MAP[row.status];
  const errorText = resolveV4ToolErrorText(row);
  const inputPreview = resolveToolInputPreview(row);
  // CUA displays structured facts via output.display; the top display keeps only the old Node REPL image channel.
  // Prefer reading canonical output, while keeping the old images and the Browser-compatible round-screenshot path.
  const display = row.output?.display ?? row.display;
  // CUA v1 history display reuses the saved input; a tool call row has a single input, and the old copy is discarded when the bridge is connected.
  const legacyDisplay =
    display?.kind === "cua" ? (({ input: _legacyInput, ...rest }) => rest)(display) : display;
  return {
    toolCall: {
      toolId: row.toolCallId,
      toolName: row.toolName,
      // kind is compatible with the legacy grouping classification: v4 no longer has the old "Orvlet Agent Immediate" form, so it directly uses a fixed tool name.
      kind: row.toolName,
      input: inputPreview.input,
      status: legacyStatus,
      output: row.output?.text,
      // V4 ToolCallRow no longer has the legacy taskNotification raw field for background Agent.
      // The final summary only falls back to output. The Agent renderer reads the content to show the activity results; therefore, in
      // Agent/Task linear bridge connections, avoiding the case where failure details still show only one empty card when projected.
      ...((row.toolName === "Agent" || row.toolName === "Task") && row.output?.text
        ? { content: row.output.text }
        : {}),
      // A v4 row contains a project; some providers only put the tool in the failure output,
      // not repaired legacy error will give ToolOutput There is no cause of failure, only one left failed The summary.
      error: errorText,
      raw: {
        error: row.error,
        rawOutput: row.output?.text,
        outputPreview: row.outputPreview,
        ...(row.mcpProgress ? { mcpProgress: row.mcpProgress } : {}),
        outputTruncated: row.output?.truncated,
        status: legacyStatus,
        toolCallId: row.toolCallId,
        toolName: row.toolName,
        v4Status: row.status,
        ...(row.cuaApp ? { cuaApp: row.cuaApp } : {}),
        ...(legacyDisplay ? { display: legacyDisplay } : {}),
        inputPreviewComplete: inputPreview.inputPreviewComplete,
        streamingRawInputLength: inputPreview.streamingRawInputLength,
      },
      startedAt: typeof row.startedAt === "number" ? row.startedAt : undefined,
    },
    // subagent not embedded child rows; v4 The tool line has no substrate, the embedded tool in the old form also
    // by Independence row (subagent/toolCall)to express.
    childToolCalls: [],
  };
}
