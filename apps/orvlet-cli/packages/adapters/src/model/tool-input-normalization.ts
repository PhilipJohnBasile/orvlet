import {
  markIncompleteRepairedToolInput,
  markUnparsedToolInput,
  type Logger,
} from "@orvlet/contracts";

interface NormalizeModelToolInputOptions {
  logger?: Logger;
  source: "generateText" | "streamText";
  toolName?: string;
}

export function normalizeModelToolInput(
  input: unknown,
  options: NormalizeModelToolInputOptions,
): unknown {
  if (input === undefined) {
    return {};
  }
  if (input === null) {
    // Upstream may already parse literal JSON "null" to native null; match string parse-null
    // recovery semantics without fabricating an original string length.
    warnAndRecoverMalformedToolInput(new TypeError("Model tool input must not be null"), options, {
      inputType: "null",
    });
    return {};
  }
  if (typeof input !== "string") {
    return input;
  }
  // Whitespace-only input is treated like an empty string (no arguments provided), not unparsable JSON.
  if (input.trim().length === 0) {
    return {};
  }

  const text = stripByteOrderMark(input);
  let normalizedInput: unknown;
  try {
    normalizedInput = JSON.parse(text);
  } catch (error) {
    const repaired = repairTruncatedToolJson(text);
    if (repaired !== undefined) {
      options.logger?.info("Model tool input JSON repaired after truncation", {
        event: "model.tool_input.repaired",
        inputLength: input.length,
        module: "adapters.model.tool-input-normalization",
        source: options.source,
        toolName: options.toolName,
      });
      return repaired;
    }
    warnAndRecoverMalformedToolInput(
      error,
      options,
      { inputLength: input.length },
      "unparsed_marker",
    );
    // Not repairable without guessing: return `{}` tagged with the non-enumerable
    // UNPARSED_TOOL_INPUT symbol so provider history/persistence still see `{}` while
    // the executor refuses execution with an unparsed-JSON validation error.
    return markUnparsedToolInput(input, error);
  }
  if (normalizedInput === null) {
    // JSON null is syntactically valid but cannot represent tool parameters; degrade to plain `{}`.
    warnAndRecoverMalformedToolInput(new TypeError("Model tool input must not be null"), options, {
      inputLength: input.length,
    });
    return {};
  }
  return normalizedInput;
}

/**
 * Closes JSON that ended early: an unterminated string and any open objects or arrays. Only the unambiguous cases are
 * repaired. Text that stops after a key, a colon, a comma, inside an escape or inside a number or literal could mean
 * several things, so it is left alone (undefined).
 */
export function repairTruncatedToolJson(text: string): Record<string, unknown> | unknown[] | undefined {
  const trimmed = text.trimEnd();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  // "key" while a string is a property name, "value" otherwise; tracks that an object entry has its value.
  const stringIsKey: boolean[] = [];
  let lastSignificant = "";
  for (const char of trimmed) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') {
        inString = false;
        lastSignificant = '"';
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      const top = closers[closers.length - 1];
      stringIsKey.push(top === "}" && (lastSignificant === "{" || lastSignificant === ","));
      continue;
    }
    if (char === "{") closers.push("}");
    else if (char === "[") closers.push("]");
    else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return undefined;
    }
    if (!/\s/u.test(char)) lastSignificant = char;
  }
  let suffix = "";
  if (inString) {
    if (escaped || stringIsKey[stringIsKey.length - 1]) return undefined;
    suffix = '"';
  } else if (lastSignificant === "," || lastSignificant === ":") {
    return undefined;
  } else if (!["}", "]", '"', "{", "["].includes(lastSignificant)) {
    // Ends inside a number or a true/false/null literal.
    return undefined;
  } else if (lastSignificant === '"' && closers[closers.length - 1] === "}") {
    // A finished string directly inside an object: a value only when it follows a colon.
    if (!/:\s*"(?:[^"\\]|\\.)*"\s*$/u.test(trimmed)) return undefined;
  }
  if (closers.length === 0 && suffix === "") return undefined;
  const closedOpenContainers = closers.length;
  const closedUnterminatedString = suffix === '"';
  try {
    const value = JSON.parse(trimmed + suffix + closers.reverse().join("")) as unknown;
    if (typeof value === "object" && value !== null) {
      return markIncompleteRepairedToolInput(value as Record<string, unknown> | unknown[], {
        rawLength: text.length,
        closedUnterminatedString,
        closedOpenContainers,
      });
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function warnAndRecoverMalformedToolInput(
  error: unknown,
  options: NormalizeModelToolInputOptions,
  inputContext: { inputLength: number } | { inputType: "null" },
  recovery: "empty_object" | "unparsed_marker" = "empty_object",
): void {
  options.logger?.warn("Model tool input JSON normalization failed", {
    event: "model.tool_input.normalize_failed",
    ...inputContext,
    module: "adapters.model.tool-input-normalization",
    parseErrorType: parseErrorType(error),
    recovery,
    source: options.source,
    status: "failed",
    toolName: options.toolName,
  });
}

function stripByteOrderMark(input: string): string {
  return input.startsWith("\uFEFF") ? input.slice(1) : input;
}

function parseErrorType(error: unknown): string {
  return error instanceof Error && error.name ? error.name : typeof error;
}
