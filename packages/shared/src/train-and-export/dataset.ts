/**
 * Training dataset validation and splitting (specs/train-and-export.md, "Datasets"). Pure: Main reads
 * and hashes the file; this checks its lines the way mlx-lm will read them.
 */

import { buildAssistantLossPreview, type AssistantLossPreview, type ChatLossMessage } from "./assistantOnlyLossRow2701.js";

export const DATASET_MAX_BYTES = 256 * 1024 * 1024;
export const DATASET_MAX_EXAMPLES = 100_000;
const MAX_ERRORS = 20;
const PREVIEW_COUNT = 5;
const PREVIEW_CHARACTERS = 400;
/** A rough, labeled estimate: about four characters per token for English text. */
const CHARACTERS_PER_TOKEN = 4;

export type DatasetFormat = "chat" | "completions" | "text" | "preference";

export interface DatasetIssue {
  readonly line: number;
  readonly message: string;
}

export interface DatasetPreview {
  readonly line: number;
  /** Plain text for display, truncated. */
  readonly text: string;
  /** Row 2701: per-token loss mask for chat examples when assistant-only loss is on. */
  readonly lossMask?: AssistantLossPreview;
}

export interface DatasetValidation {
  readonly ok: boolean;
  readonly format?: DatasetFormat;
  readonly examples: number;
  readonly errors: readonly DatasetIssue[];
  /** Total errors (only the first 20 are listed). */
  readonly errorCount: number;
  readonly preview: readonly DatasetPreview[];
  readonly characters: number;
  /** Estimated from characters, not from a tokenizer; the worker reports exact counts. */
  readonly estimatedTokens: number;
  readonly longestEstimatedTokens: number;
}

const ROLES = new Set(["system", "user", "assistant", "tool"]);

function formatOf(value: Record<string, unknown>): DatasetFormat | undefined {
  if ("chosen" in value || "rejected" in value) return "preference";
  if ("prompt" in value && "completion" in value) return "completions";
  if ("messages" in value) return "chat";
  if ("text" in value) return "text";
  return undefined;
}

/** The example's text for size and preview, or an error. */
function checkExample(value: Record<string, unknown>, format: DatasetFormat): { text: string } | { error: string } {
  if (format === "preference") {
    const { prompt, chosen, rejected } = value;
    if ([prompt, chosen, rejected].some((part) => typeof part !== "string" || !part.trim())) {
      return { error: "Preference data needs non-empty `prompt`, `chosen` and `rejected` strings." };
    }
    if (chosen === rejected) return { error: "`chosen` and `rejected` must differ." };
    return { text: `User: ${prompt}\nChosen: ${chosen}\nRejected: ${rejected}` };
  }
  if (format === "completions") {
    const { prompt, completion } = value;
    if (typeof prompt !== "string" || !prompt.trim()) return { error: "`prompt` must be a non-empty string." };
    if (typeof completion !== "string" || !completion.trim()) return { error: "`completion` must be a non-empty string." };
    return { text: `User: ${prompt}\nAssistant: ${completion}` };
  }
  if (format === "text") {
    const { text } = value;
    if (typeof text !== "string" || !text.trim()) return { error: "`text` must be a non-empty string." };
    return { text };
  }
  const { messages, tools } = value;
  if (!Array.isArray(messages) || messages.length === 0) return { error: "`messages` must be a non-empty array." };
  if (tools !== undefined && !Array.isArray(tools)) return { error: "`tools` must be an array when present." };
  const parts: string[] = [];
  let assistant = false;
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return { error: `Message ${index + 1} is not an object.` };
    const { role, content } = message as Record<string, unknown>;
    if (typeof role !== "string" || !ROLES.has(role)) {
      return { error: `Message ${index + 1} has role ${JSON.stringify(role)}; use system, user, assistant or tool.` };
    }
    if (typeof content !== "string") return { error: `Message ${index + 1} needs string \`content\`.` };
    if (role === "assistant") assistant = true;
    parts.push(`${role[0]!.toUpperCase()}${role.slice(1)}: ${content}`);
  }
  if (!assistant) return { error: "A chat example needs at least one assistant message to learn from." };
  return { text: parts.join("\n") };
}

/**
 * Validates JSONL training data. The format comes from the first valid line, as in mlx-lm; every
 * other line must have the same format. Blank lines are errors (mlx-lm cannot parse them).
 */
export function validateTrainingDataset(content: string, options: { assistantOnlyLoss?: boolean } = {}): DatasetValidation {
  const errors: DatasetIssue[] = [];
  let errorCount = 0;
  const addError = (line: number, message: string) => {
    errorCount += 1;
    if (errors.length < MAX_ERRORS) errors.push({ line, message });
  };
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  let format: DatasetFormat | undefined;
  let examples = 0;
  let characters = 0;
  let longest = 0;
  const preview: DatasetPreview[] = [];
  if (lines.length > DATASET_MAX_EXAMPLES) addError(DATASET_MAX_EXAMPLES + 1, `A dataset has at most ${DATASET_MAX_EXAMPLES} examples.`);
  for (const [index, raw] of lines.slice(0, DATASET_MAX_EXAMPLES).entries()) {
    const line = index + 1;
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!text.trim()) {
      addError(line, "Empty line.");
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      addError(line, "Not valid JSON.");
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      addError(line, "Each line must be a JSON object.");
      continue;
    }
    const record = value as Record<string, unknown>;
    const lineFormat = formatOf(record);
    if (!lineFormat) {
      addError(line, "Use `messages` (chat), `prompt` and `completion`, `text`, or `prompt`/`chosen`/`rejected` (preference).");
      continue;
    }
    format ??= lineFormat;
    if (lineFormat !== format) {
      addError(line, `This line is ${lineFormat} data; the dataset is ${format} data (from its first line).`);
      continue;
    }
    const checked = checkExample(record, format);
    if ("error" in checked) {
      addError(line, checked.error);
      continue;
    }
    examples += 1;
    characters += checked.text.length;
    longest = Math.max(longest, Math.ceil(checked.text.length / CHARACTERS_PER_TOKEN));
    if (preview.length < PREVIEW_COUNT) {
      preview.push({
        line,
        text: checked.text.length > PREVIEW_CHARACTERS ? `${checked.text.slice(0, PREVIEW_CHARACTERS)}…` : checked.text,
        ...(options.assistantOnlyLoss && format === "chat"
          ? { lossMask: buildAssistantLossPreview(record.messages as ChatLossMessage[], true) }
          : {}),
      });
    }
  }
  if (lines.length === 0) addError(1, "The file is empty.");
  return {
    ok: errorCount === 0 && examples > 0,
    ...(format ? { format } : {}),
    examples,
    errors,
    errorCount,
    preview,
    characters,
    estimatedTokens: Math.ceil(characters / CHARACTERS_PER_TOKEN),
    longestEstimatedTokens: longest,
  };
}

/** A small seeded generator (mulberry32) so a split depends only on the dataset's hash. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface DatasetSplit {
  readonly train: readonly number[];
  readonly valid: readonly number[];
}

/**
 * Splits `count` examples into training and validation line indexes: 10 % for validation when that is
 * at least one batch, otherwise none (mlx-lm needs a full batch to validate). Deterministic for a
 * given SHA-256 hex seed.
 */
export function splitTrainingDataset(count: number, batchSize: number, sha256: string): DatasetSplit {
  const order = Array.from({ length: count }, (_, index) => index);
  const random = seededRandom(Number.parseInt(sha256.slice(0, 8), 16) || 1);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [order[index], order[other]] = [order[other]!, order[index]!];
  }
  const validCount = Math.round(count * 0.1);
  if (validCount < batchSize || count - validCount < batchSize) {
    return { train: [...order].sort((a, b) => a - b), valid: [] };
  }
  return {
    train: order.slice(validCount).sort((a, b) => a - b),
    valid: order.slice(0, validCount).sort((a, b) => a - b),
  };
}
