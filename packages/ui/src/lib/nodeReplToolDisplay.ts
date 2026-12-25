import type { BrowserVerificationReceipt } from "@orvlet/shared";
import { readBrowserVerificationEvidence } from "@/browser-use/browserVerificationEvidence.js";
import type { TaskChatToolCall as ChatToolCall } from "@/lib/taskChatMessageTypes.js";

export type NodeReplOperation = "run" | "reset" | "add-module-dir";

export interface NodeReplDisplayImage {
  base64: string;
  mimeType: string;
}

export interface NodeReplDisplayError {
  summary: string;
  stack?: string;
}

export interface NodeReplPersistedResult {
  artifactPath: string;
  sizeLabel: string;
}

export interface NodeReplDisplayModel {
  operation: NodeReplOperation;
  verifications: BrowserVerificationReceipt[];
  userTitle?: string;
  code?: string;
  moduleDirectory?: string;
  resultText?: string;
  error?: NodeReplDisplayError;
  images: NodeReplDisplayImage[];
  persistedResult?: NodeReplPersistedResult;
  displaySource?: "browser_turn_end";
}

const IMPLEMENTATION_TITLE_PATTERN = /(?:\bjs\b|\bjavascript\b|node[\s_-]*repl)/i;
const LEADING_BLANK_LINES_PATTERN = /^(?:[ \t]*\r?\n)+/;
const PROJECTED_COMPLETION_MARKER_PATTERN = /(^|\n)=> /g;
const PROJECTED_IMAGE_PLACEHOLDER_PATTERN = /^\[Attached image\/[^\]]+\]$/u;
const IMAGE_MIME_TYPE_PATTERN = /^image\/[a-z0-9.+-]+$/iu;
const PERSISTED_OUTPUT_PATTERN =
  /^<persisted-output>\s*\nOutput too large \(([^)]+)\)\. Full output saved to: ([^\n]+)\n\nPreview \([^)]+\):\n([\s\S]*?)\n<\/persisted-output>\s*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? value : undefined;
}

function readFirstStringField(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = readNonEmptyString(value[key]);
    if (candidate) {
      return candidate;
    }
  }

  return undefined;
}

function readRawInput(raw: unknown): unknown {
  if (!isRecord(raw)) {
    return undefined;
  }

  return raw.rawInput ?? raw.input;
}

function readRawOutput(raw: unknown): unknown {
  if (!isRecord(raw)) {
    return undefined;
  }

  return raw.rawOutput ?? raw.output ?? raw.result;
}

function resolveOperation(toolCall: ChatToolCall): NodeReplOperation {
  const toolName = (toolCall.toolName?.trim() || toolCall.kind).toLowerCase();
  // Actual MCP tools will carry the mcp__node_repl__ prefix; only the old built-in name is used.
  // Displaying sets reset/configure errors is implemented in JavaScript.
  if (toolName === "js_reset" || toolName === "mcp__node_repl__js_reset") {
    return "reset";
  }
  if (
    toolName === "js_add_node_module_dir" ||
    toolName === "mcp__node_repl__js_add_node_module_dir"
  ) {
    return "add-module-dir";
  }
  return "run";
}

function parseInputRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readInputRecords(toolCall: ChatToolCall): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const candidate of [toolCall.input, readRawInput(toolCall.raw)]) {
    const record = parseInputRecord(candidate);
    if (record && !records.includes(record)) {
      records.push(record);
    }
  }

  return records;
}

function readUserTitle(
  toolCall: ChatToolCall,
  inputs: readonly Record<string, unknown>[],
): string | undefined {
  // The full picture may be only the raw input or the top title. Keep the user title; do not lose it just because the main input is code only.
  for (const candidate of [...inputs.map((input) => input.title), toolCall.title]) {
    const title = readNonEmptyString(candidate)?.trim();
    if (title && !IMPLEMENTATION_TITLE_PATTERN.test(title)) {
      return title;
    }
  }

  return undefined;
}

function readInputString(
  inputs: readonly Record<string, unknown>[],
  keys: readonly string[],
): string | undefined {
  for (const input of inputs) {
    const value = readFirstStringField(input, keys);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function extractText(value: unknown, depth = 0): string | undefined {
  if (depth > 4) {
    return undefined;
  }

  const directString = readNonEmptyString(value);
  if (directString) {
    return directString;
  }

  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractText(item, depth + 1))
      .filter((item): item is string => item !== undefined);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  if (value.type === "text") {
    const textValue = readFirstStringField(value, ["value", "text", "content"]);
    if (textValue) {
      return textValue;
    }
  }

  const logs = readNonEmptyString(value.logs);
  const result = extractText(value.result, depth + 1);
  if (logs || result) {
    return [logs, result].filter((item): item is string => item !== undefined).join("\n");
  }

  for (const key of ["value", "output", "text", "content", "stdout", "message"] as const) {
    const text = extractText(value[key], depth + 1);
    if (text) {
      return text;
    }
  }

  return undefined;
}

function removeProjectedCompletionMarkers(text: string | undefined): string | undefined {
  if (!text) {
    return text;
  }

  // The project uses "=> " to distinguish the completed value from the log, but it is an internal protocol marker that should not be shown to the user.
  return text.replace(PROJECTED_COMPLETION_MARKER_PATTERN, "$1");
}

function removeProjectedImagePlaceholders(
  text: string | undefined,
  hasImages: boolean,
): string | undefined {
  if (!text || !hasImages) return text;

  // Agent/Provider requires the image text to be placed, but the tool card has kept displaying the actual image;
  // If you continue to render the projected text, the user will see the image and the "Attached MCP image" description from the internal convention.
  const visibleLines = text
    .split("\n")
    .filter((line) => !PROJECTED_IMAGE_PLACEHOLDER_PATTERN.test(line.trim()));
  const withoutPlaceholder = visibleLines.join("\n").trim();
  return withoutPlaceholder === "(no output)" || withoutPlaceholder.length === 0
    ? undefined
    : withoutPlaceholder;
}

function removeLeadingBlankLines(code: string | undefined): string | undefined {
  if (!code) {
    return code;
  }

  // The execution content generated by the model often has blank lines before the first effective line; remove only the blank lines to avoid damaging the codecs.
  return code.replace(LEADING_BLANK_LINES_PATTERN, "");
}

function extractError(value: unknown, depth = 0): NodeReplDisplayError | undefined {
  if (depth > 4) {
    return undefined;
  }

  if (typeof value === "string") {
    const summary = value.trim();
    return summary.length > 0 ? { summary } : undefined;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  if ("error" in value) {
    const nested = extractError(value.error, depth + 1);
    if (nested) {
      return nested;
    }
  }

  const message = readFirstStringField(value, ["message", "errorText"]);
  const name = readNonEmptyString(value.name)?.trim();
  const stack = readNonEmptyString(value.stack);
  if (message) {
    const normalizedMessage = message.trim();
    return {
      summary:
        name && !normalizedMessage.startsWith(`${name}:`)
          ? `${name}: ${normalizedMessage}`
          : normalizedMessage,
      ...(stack ? { stack } : {}),
    };
  }

  return undefined;
}

function extractImages(values: unknown[]): NodeReplDisplayImage[] {
  const images: NodeReplDisplayImage[] = [];
  const seen = new Set<string>();
  const visited = new Set<object>();
  const addImage = (value: Record<string, unknown>) => {
    // previous built-in result Use of {images:[{base64,mimeType}]}, actual MCP
    // Use of content in {type:"image",data,mimeType}. Special renderer The two forms of history must be compatible.
    const base64 = readNonEmptyString(value.base64) ?? readNonEmptyString(value.data);
    const mimeType = readNonEmptyString(value.mimeType)?.trim();
    if (!base64 || !mimeType || !IMAGE_MIME_TYPE_PATTERN.test(mimeType)) {
      return;
    }
    const key = `${mimeType}:${base64.length}:${base64.slice(0, 24)}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    images.push({ base64, mimeType });
  };
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    if (value.type === "image" || "base64" in value) addImage(value);
    for (const child of Object.values(value)) visit(child);
  };

  for (const value of values) {
    visit(value);
  }

  return images;
}

function hasBrowserTurnEndDisplay(value: unknown, visited = new Set<object>()): boolean {
  if (!value || typeof value !== "object" || visited.has(value)) return false;
  visited.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasBrowserTurnEndDisplay(item, visited));
  }
  if (!isRecord(value)) return false;
  if (value.kind === "node_repl_images" && value.source === "browser_turn_end") return true;
  return Object.values(value).some((item) => hasBrowserTurnEndDisplay(item, visited));
}

function parsePersistedResult(text: string | undefined): {
  resultText?: string;
  persistedResult?: NodeReplPersistedResult;
} {
  if (!text) {
    return {};
  }

  const match = PERSISTED_OUTPUT_PATTERN.exec(text);
  if (!match) {
    return { resultText: text };
  }

  const [, sizeLabel, artifactPath, preview] = match;
  if (!sizeLabel || !artifactPath) {
    return { resultText: text };
  }

  return {
    ...(preview?.trim() ? { resultText: preview } : {}),
    persistedResult: {
      artifactPath: artifactPath.trim(),
      sizeLabel: sizeLabel.trim(),
    },
  };
}

export function buildNodeReplDisplayModel(toolCall: ChatToolCall): NodeReplDisplayModel {
  const inputs = readInputRecords(toolCall);
  const outputCandidates = [toolCall.output, readRawOutput(toolCall.raw)].filter(
    (value) => value !== undefined,
  );
  const projectedText = outputCandidates
    .map((candidate) => extractText(candidate))
    .find((candidate) => candidate !== undefined);
  // in real time tool.updated the display put in raw.result In the end snapshot and take
  // completed part of metadata directly as raw. Only scanning raw.result The picture will disappear after the conversation ends.
  const images = extractImages([...outputCandidates, toolCall.raw]);
  const persisted = parsePersistedResult(
    removeProjectedImagePlaceholders(
      removeProjectedCompletionMarkers(projectedText),
      images.length > 0,
    ),
  );

  return {
    operation: resolveOperation(toolCall),
    verifications: readBrowserVerificationEvidence(toolCall),
    userTitle: readUserTitle(toolCall, inputs),
    code: removeLeadingBlankLines(readInputString(inputs, ["code"])),
    moduleDirectory: readInputString(inputs, ["dir", "path"])?.trim(),
    ...persisted,
    ...(hasBrowserTurnEndDisplay(toolCall.raw)
      ? { displaySource: "browser_turn_end" as const }
      : {}),
    error:
      extractError(toolCall.error) ??
      (toolCall.status === "failed"
        ? outputCandidates.map((candidate) => extractError(candidate)).find(Boolean)
        : undefined),
    images,
  };
}
