// ============================================================
// Unparsed tool-input JSON marker
// ============================================================
// When a model emits tool arguments that cannot be parsed as JSON, the adapter replaces
// them with `{}` tagged by this symbol so the executor returns an unparsed-JSON validation
// error without executing the tool. Using a symbol keeps JSON serialization, provider
// history, persistence, model-io, and protocol events seeing `{}` while carrying the raw
// preview in-process to the executor.

/** Maximum preview prefix length (UTF-16 code units) shown in the model error message. */
export const UNPARSED_TOOL_INPUT_PREVIEW_LENGTH = 200;
/** Maximum single-line parse error length (UTF-16 code units) carried in the marker. */
export const UNPARSED_TOOL_INPUT_ERROR_LENGTH = 200;

export const UNPARSED_TOOL_INPUT = Symbol.for("orvlet.unparsedToolInput");
export const INCOMPLETE_REPAIRED_TOOL_INPUT = Symbol.for("orvlet.incompleteRepairedToolInput");

export interface UnparsedToolInput {
  /** First 200 UTF-16 code units of the raw string, dropping a dangling trailing high surrogate. */
  preview: string;
  /** UTF-16 length of the raw string. */
  length: number;
  /** Bounded, single-line JSON parse error message when available (at most 200 UTF-16 code units). */
  parseError?: string;
}

/**
 * Provenance metadata attached via a non-enumerable symbol when JSON repair closed an
 * unterminated string or open container (`specs/qwen-execution-hardening.md`). Non-enumerable
 * attachment preserves plain-object equality and JSON serialization while allowing mutating
 * file-tool preflight checks to block truncated writes.
 */
export interface IncompleteRepairedToolInput {
  readonly hadIncompleteArguments: true;
  readonly rawLength: number;
  readonly closedUnterminatedString: boolean;
  readonly closedOpenContainers: number;
}

export function markIncompleteRepairedToolInput<T extends object>(
  value: T,
  meta: Omit<IncompleteRepairedToolInput, "hadIncompleteArguments">,
): T {
  Object.defineProperty(value, INCOMPLETE_REPAIRED_TOOL_INPUT, {
    value: {
      hadIncompleteArguments: true,
      rawLength: meta.rawLength,
      closedUnterminatedString: meta.closedUnterminatedString,
      closedOpenContainers: meta.closedOpenContainers,
    } satisfies IncompleteRepairedToolInput,
    enumerable: false,
    configurable: true,
  });
  return value;
}

export function readIncompleteRepairedToolInput(
  input: unknown,
): IncompleteRepairedToolInput | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  return (input as Record<PropertyKey, IncompleteRepairedToolInput | undefined>)[
    INCOMPLETE_REPAIRED_TOOL_INPUT
  ];
}

export function markUnparsedToolInput(raw: string, parseError?: unknown): Record<string, never> {
  const marked: Record<PropertyKey, unknown> = {};
  const formattedError = formatParseError(parseError);
  marked[UNPARSED_TOOL_INPUT] = {
    preview: truncateSurrogateSafe(raw, UNPARSED_TOOL_INPUT_PREVIEW_LENGTH),
    length: raw.length,
    ...(formattedError ? { parseError: formattedError } : {}),
  } satisfies UnparsedToolInput;
  return marked as Record<string, never>;
}

export function readUnparsedToolInput(input: unknown): UnparsedToolInput | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  return (input as Record<PropertyKey, UnparsedToolInput | undefined>)[UNPARSED_TOOL_INPUT];
}

function formatParseError(error: unknown): string | undefined {
  const rawMessage =
    error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  if (!rawMessage) return undefined;
  const normalized = rawMessage.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= UNPARSED_TOOL_INPUT_ERROR_LENGTH) return normalized;
  return `${truncateSurrogateSafe(normalized, UNPARSED_TOOL_INPUT_ERROR_LENGTH - 1)}\u2026`;
}

function truncateSurrogateSafe(text: string, maxLength: number): string {
  const head = text.slice(0, maxLength);
  const last = head.charCodeAt(head.length - 1);
  // Do not split a surrogate pair: drop a trailing high surrogate.
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}
