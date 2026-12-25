import { readBrowserVerificationDisplayChecks } from "./browser-verification-display.js";
import {
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  CONVENE_COUNCIL_TOOL_NAME,
  ConveneCouncilOutputSchema,
  RespondToCoordinatorOutputSchema,
  MCP_TOOL_DISPLAY_MAX_DESCRIPTION_CHARS,
  MCP_TOOL_DISPLAY_MAX_NAME_CHARS,
  SEND_MESSAGE_TOOL_NAME,
  SendMessageOutputSchema,
  TASK_OUTPUT_DISPLAY_MAX_OUTPUT_CHARS,
  TASK_OUTPUT_DISPLAY_MAX_STATUS_CHARS,
  TASK_OUTPUT_TOOL_NAME,
  TaskOutputResultSchema,
  TASK_STOP_TOOL_NAME,
  TaskStopOutputSchema,
  FILE_DIFFS_DISPLAY_MAX_FILES,
  extensionResultDisplayPayloadSchema,
  isWellFormedExtensionResultDisplay,
  type DiffHunk,
  type ToolResultDisplayPayload,
} from "@orvlet/contracts";
import { createBashResultDisplay } from "./bash-result-display.js";
import { countPatchLines } from "../diff.js";
import { boundDisplayText } from "./display-text.js";
import { createCreateWorkflowDisplay } from "./create-workflow-display.js";
import { createWorkflowObservationDisplay } from "./workflow-observation-display.js";

// After decoupling create-workflow-display.ts, there is an output (handlers/create-workflow.ts still imports from here).
export { createCreateWorkflowDisplay } from "./create-workflow-display.js";
import { isRecord } from "./utils.js";
import { boundedStructuredContentJson } from "../../mcp/mcp-apps/app-tool-calls.js";

const MAX_DISPLAY_DIFF_HUNKS = 8;
const MAX_DISPLAY_DIFF_LINES = 160;
const MAX_SEND_MESSAGE_DISPLAY_FIELD_BYTES = 4 * 1024;
const MAX_TASK_STOP_DISPLAY_FIELD_BYTES = 16 * 1024;
export const MAX_NODE_REPL_DISPLAY_IMAGE_BASE64_BYTES = 200 * 1024;
const MAX_NODE_REPL_DISPLAY_IMAGES = 2;

export function createMcpToolDisplay(
  metadata:
    | {
        serverName: string;
        toolName: string;
        description?: string;
        appResourceUri?: string;
      }
    | undefined,
  output?: unknown,
): ToolResultDisplayPayload | undefined {
  if (!metadata) return undefined;
  const serverName = boundMcpDisplayText(metadata.serverName, MCP_TOOL_DISPLAY_MAX_NAME_CHARS);
  const toolName = boundMcpDisplayText(metadata.toolName, MCP_TOOL_DISPLAY_MAX_NAME_CHARS);
  if (!serverName || !toolName) return undefined;
  const description = metadata.description
    ? boundMcpDisplayText(metadata.description, MCP_TOOL_DISPLAY_MAX_DESCRIPTION_CHARS)
    : undefined;
  // MCP Apps and explicitly tagged evidence cards share the existing bounded structured capture.
  const appResourceUri =
    metadata.appResourceUri && metadata.appResourceUri.length <= 2048
      ? metadata.appResourceUri
      : undefined;
  const structured = isRecord(output) && isRecord(output.structuredContent) ? output.structuredContent : undefined;
  const isProductEvidence = structured?.kind === "product_evidence";
  const appStructuredContentJson = appResourceUri || isProductEvidence
    ? boundedStructuredContentJson(output) ?? (isProductEvidence
      ? '{"kind":"product_evidence","captureUnavailable":true}' : undefined)
    : undefined;
  const a2uiMessagesJson = boundedA2uiMessagesJson(output);
  return {
    kind: "mcp_tool",
    serverName,
    toolName,
    ...(description ? { description } : {}),
    ...(appResourceUri ? { appResourceUri } : {}),
    ...(appStructuredContentJson ? { appStructuredContentJson } : {}),
    ...(a2uiMessagesJson ? { a2uiMessagesJson } : {}),
  };
}

/** Bound of the captured A2UI resource text; a larger payload becomes the oversize marker. */
export const MCP_A2UI_MESSAGES_MAX_CHARS = 64 * 1024;
/** Stands in for an A2UI payload too large to capture; the surface card says so. */
export const MCP_A2UI_OVERSIZE_MARKER = '{"orvletA2uiCapture":"tooLarge"}';
const A2UI_MIME_TYPES = new Set(["application/json+a2ui", "application/a2ui+json"]);

/**
 * The text of the A2UI resources in an MCP tool result (specs/a2ui-surfaces.md): every embedded
 * resource whose MIME type is an A2UI type, joined as one JSON array of messages. Nothing else of
 * the result is copied, and the model's view of the result is unchanged.
 */
export function boundedA2uiMessagesJson(output: unknown): string | undefined {
  if (!isRecord(output) || !Array.isArray(output.content)) return undefined;
  const messages: unknown[] = [];
  let found = false;
  for (const block of output.content) {
    if (!isRecord(block) || block.type !== "resource" || !isRecord(block.resource)) continue;
    const mimeType = typeof block.resource.mimeType === "string" ? block.resource.mimeType.split(";")[0]!.trim().toLowerCase() : "";
    if (!A2UI_MIME_TYPES.has(mimeType) || typeof block.resource.text !== "string") continue;
    found = true;
    const text = block.resource.text;
    if (text.length > MCP_A2UI_MESSAGES_MAX_CHARS) return MCP_A2UI_OVERSIZE_MARKER;
    try {
      const value: unknown = JSON.parse(text);
      if (Array.isArray(value)) messages.push(...value);
      else messages.push(value);
    } catch {
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          messages.push(JSON.parse(line));
        } catch {
          messages.push({ orvletA2uiCapture: "unreadableLine" });
        }
      }
    }
  }
  if (!found) return undefined;
  const json = JSON.stringify(messages);
  return json.length <= MCP_A2UI_MESSAGES_MAX_CHARS ? json : MCP_A2UI_OVERSIZE_MARKER;
}

export function createToolResultDisplay(
  toolName: string,
  output: unknown,
  options?: {
    mcp?: {
      serverName: string;
      toolName: string;
      official?: boolean;
      description?: string;
      appResourceUri?: string;
    };
  },
): ToolResultDisplayPayload | undefined {
  if (toolName === "Bash") return createBashResultDisplay(output);

  if (toolName === CONVENE_COUNCIL_TOOL_NAME) {
    const parsed = ConveneCouncilOutputSchema.safeParse(output);
    if (!parsed.success) return undefined;
    if (!parsed.data.ok) return { kind: "model_council", result: parsed.data };
    const { delegates: _delegates, turnId: _turnId, verdict, ...summary } = parsed.data;
    const { status, consensus, recommendation, scores, error } = verdict;
    return { kind: "model_council", result: { ...summary, verdict: { status, consensus, recommendation, scores, error } } };
  }

  // Extension tools (specs/extensions.md, "Result display"): validated again here; invalid is dropped.
  if (isRecord(output) && isRecord(output.extensionDisplay)) {
    const parsed = extensionResultDisplayPayloadSchema.safeParse(output.extensionDisplay);
    return parsed.success && isWellFormedExtensionResultDisplay(parsed.data) ? parsed.data : undefined;
  }

  const officialMcp = options?.mcp?.official === true &&
    options.mcp.serverName === "node_repl" && options.mcp.toolName === "js";
  const nodeReplDisplay = createNodeReplDisplay(toolName, output, options?.mcp ? officialMcp : undefined);
  if (nodeReplDisplay) return nodeReplDisplay;

  const createWorkflow = createCreateWorkflowDisplay(toolName, output);
  if (createWorkflow) return createWorkflow;

  const workflowObservation = createWorkflowObservationDisplay(toolName, output);
  if (workflowObservation) return workflowObservation;

  if (options?.mcp) return createMcpToolDisplay(options.mcp, output);

  if (toolName === SEND_MESSAGE_TOOL_NAME) {
    const parsed = SendMessageOutputSchema.safeParse(output);
    if (!parsed.success) return undefined;
    // display does not go through the tool result budget; it must be recorded with individual lengths in real-time events and persistence metadata.
    const error =
      parsed.data.error === undefined
        ? undefined
        : boundDisplayText(parsed.data.error, MAX_SEND_MESSAGE_DISPLAY_FIELD_BYTES).value;
    const message =
      parsed.data.message === undefined
        ? undefined
        : boundDisplayText(parsed.data.message, MAX_SEND_MESSAGE_DISPLAY_FIELD_BYTES).value;
    return {
      kind: "local_agent_message",
      status: parsed.data.status,
      ...(error !== undefined ? { error } : {}),
      ...(message !== undefined ? { message } : {}),
    };
  }

  if (toolName === TASK_STOP_TOOL_NAME) {
    const parsed = TaskStopOutputSchema.safeParse(output);
    if (!parsed.success) return undefined;
    const command =
      parsed.data.command === undefined
        ? undefined
        : boundDisplayText(parsed.data.command, MAX_TASK_STOP_DISPLAY_FIELD_BYTES);
    const message = boundDisplayText(
      compactTaskStopDisplayMessage(parsed.data),
      MAX_TASK_STOP_DISPLAY_FIELD_BYTES,
    );
    const truncated = command?.truncated === true || message.truncated;
    return {
      kind: "task_stop",
      taskId: parsed.data.task_id,
      taskType: parsed.data.task_type,
      ...(command !== undefined ? { command: command.value } : {}),
      message: message.value,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (toolName === TASK_OUTPUT_TOOL_NAME) {
    const parsed = TaskOutputResultSchema.safeParse(output);
    if (!parsed.success) return undefined;
    const taskStatus = parsed.data.task?.status
      .trim()
      .slice(0, TASK_OUTPUT_DISPLAY_MAX_STATUS_CHARS);
    const fullOutput = parsed.data.task?.output.trimEnd();
    const hasOutput = fullOutput !== undefined && fullOutput.trim().length > 0;
    const truncated = hasOutput && fullOutput.length > TASK_OUTPUT_DISPLAY_MAX_OUTPUT_CHARS;

    // UI display is independent of provider content restrictions; the full TaskOutput XML is prohibited.
    // or result objects in real-time events and sustainability metadata.
    return {
      kind: "task_output",
      retrievalStatus: parsed.data.retrieval_status,
      ...(taskStatus ? { taskStatus } : {}),
      ...(hasOutput ? { output: fullOutput.slice(0, TASK_OUTPUT_DISPLAY_MAX_OUTPUT_CHARS) } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (toolName === RESPOND_TO_COORDINATOR_TOOL_NAME) {
    const parsed = RespondToCoordinatorOutputSchema.safeParse(output);
    if (!parsed.success) return undefined;
    return {
      kind: "respond_to_coordinator",
      status: parsed.data.status,
    };
  }

  const fileDiffs = createFileDiffsDisplay(output);
  if (fileDiffs) return fileDiffs;

  if (!isRecord(output)) return undefined;
  const filePath = output.filePath;
  const structuredPatch = output.structuredPatch;
  if (typeof filePath !== "string" || !Array.isArray(structuredPatch)) {
    return undefined;
  }

  const hunks = structuredPatch.filter(isDiffHunk);
  if (hunks.length === 0) return undefined;

  const { additions, deletions } = countPatchLines(hunks);
  const { patch: boundedPatch, truncated } = boundDiffHunks(hunks);
  return {
    kind: "file_diff",
    filePath,
    additions,
    deletions,
    structuredPatch: boundedPatch,
    truncated,
  };
}

function boundMcpDisplayText(value: string, maxChars: number): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const bounded = trimmed.slice(0, maxChars);
  // MCP discovery External input, directly slice Maybe in UTF-16 surrogate pair
  // Intermediate cutting, generating unstable cross-events, sustainability and replayable snapshot The string.
  // If the boundary is high surrogate Then, remove this half character, guarantee display Always secure sequence.
  const lastCodeUnit = bounded.charCodeAt(bounded.length - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? bounded.slice(0, -1) : bounded;
}

function createNodeReplDisplay(
  toolName: string,
  output: unknown,
  officialMcp?: boolean,
): ToolResultDisplayPayload | undefined {
  if (toolName !== "js" && toolName !== "mcp__node_repl__js") return undefined;
  if (!isRecord(output)) return undefined;

  const candidates = [
    ...(Array.isArray(output.images) ? output.images : []),
    ...(Array.isArray(output.content) ? output.content : []),
  ];
  const verifications = officialMcp === false ? [] : readBrowserVerificationDisplayChecks(output, officialMcp === true);
  const images: Array<{ base64: string; mimeType: string }> = [];
  let truncated = false;

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const mimeType = candidate.mimeType;
    const encoded = candidate.base64 ?? candidate.data;
    if (
      typeof mimeType !== "string" ||
      !/^image\/[a-z0-9.+-]+$/iu.test(mimeType) ||
      typeof encoded !== "string"
    ) {
      continue;
    }
    const base64 = encoded.startsWith("data:")
      ? encoded.slice(Math.max(0, encoded.indexOf(",") + 1))
      : encoded;
    if (
      base64.length === 0 ||
      Buffer.byteLength(base64, "utf8") > MAX_NODE_REPL_DISPLAY_IMAGE_BASE64_BYTES
    ) {
      truncated = true;
      continue;
    }
    if (images.length >= MAX_NODE_REPL_DISPLAY_IMAGES) {
      truncated = true;
      continue;
    }
    images.push({ base64, mimeType });
  }

  if (images.length === 0 && verifications.length === 0) return undefined;
  return {
    kind: "node_repl_images",
    ...(images.length > 0 ? { images } : {}),
    ...(verifications.length > 0 ? { verifications } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

function compactTaskStopDisplayMessage(output: {
  command?: string;
  message: string;
  task_id: string;
}): string {
  if (output.command === undefined) {
    return output.message;
  }

  // TaskStop The standard success document will be command and re-cover the number; display There is already
  // Independence command Fields, result lines only retain the stop conclusion.
  const standardMessage = `Successfully stopped task: ${output.task_id} (${output.command})`;
  return output.message === standardMessage
    ? `Successfully stopped task: ${output.task_id}`
    : output.message;
}

function isDiffHunk(value: unknown): value is DiffHunk {
  if (!isRecord(value)) return false;
  return (
    typeof value.oldStart === "number" &&
    typeof value.oldLines === "number" &&
    typeof value.newStart === "number" &&
    typeof value.newLines === "number" &&
    Array.isArray(value.lines) &&
    value.lines.every((line) => typeof line === "string")
  );
}

/**
 * `files` of a multi-file edit (ApplyPatch, ast_edit): one bounded diff per file. Each file keeps its
 * own line budget so a long first file does not hide the others.
 */
function createFileDiffsDisplay(output: unknown): ToolResultDisplayPayload | undefined {
  if (!isRecord(output) || !Array.isArray(output.files) || !Array.isArray(output.checkpointFiles)) return undefined;
  const files: Extract<ToolResultDisplayPayload, { kind: "file_diffs" }>["files"] = [];
  for (const file of output.files) {
    if (!isRecord(file) || !Array.isArray(file.structuredPatch)) continue;
    const shownPath =
      typeof file.movePath === "string" ? file.movePath : typeof file.filePath === "string" ? file.filePath : undefined;
    if (!shownPath) continue;
    const hunks = file.structuredPatch.filter(isDiffHunk);
    const { additions, deletions } = countPatchLines(hunks);
    const { patch, truncated } = boundDiffHunks(hunks);
    files.push({ filePath: shownPath, additions, deletions, structuredPatch: patch, ...(truncated ? { truncated } : {}) });
  }
  if (files.length === 0) return undefined;
  const shown = files.slice(0, FILE_DIFFS_DISPLAY_MAX_FILES);
  return {
    kind: "file_diffs",
    files: shown,
    ...(files.length > shown.length ? { omittedFiles: files.length - shown.length } : {}),
  };
}

function boundDiffHunks(hunks: DiffHunk[]): { patch: DiffHunk[]; truncated: boolean } {
  const bounded: DiffHunk[] = [];
  let remainingLines = MAX_DISPLAY_DIFF_LINES;
  let truncated = hunks.length > MAX_DISPLAY_DIFF_HUNKS;

  for (const hunk of hunks.slice(0, MAX_DISPLAY_DIFF_HUNKS)) {
    if (remainingLines <= 0) {
      truncated = true;
      break;
    }

    const lines = hunk.lines.slice(0, remainingLines);
    bounded.push({ ...hunk, lines });
    remainingLines -= lines.length;
    if (lines.length < hunk.lines.length) {
      truncated = true;
      break;
    }
  }

  return { patch: bounded, truncated };
}
