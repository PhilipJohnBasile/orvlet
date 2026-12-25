export interface OrvletStreamingToolInputState {
  deltaCount?: number;
  lastPreviewAt?: number;
  lastPreviewRawInputLength?: number;
  rawInput: string;
}

export interface OrvletStreamingToolInputPreview {
  complete: boolean;
  input: unknown;
  rawInput: string;
}

export type OrvletStreamingToolInputPreviewMode = "active-live" | "background-summary";

export const ORVLET_ACTIVE_STREAMING_TOOL_INPUT_EAGER_DELTA_COUNT = 1;
export const ORVLET_ACTIVE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS = 750;
export const ORVLET_ACTIVE_STREAMING_TOOL_INPUT_PREVIEW_MIN_RAW_GROWTH = 8 * 1024;
export const ORVLET_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS = 1_000;
export const ORVLET_ACTIVE_STREAMING_TOOL_INPUT_TIME_BUDGET_MAX_RAW_INPUT =
  ORVLET_ACTIVE_STREAMING_TOOL_INPUT_PREVIEW_MIN_RAW_GROWTH;

const PARTIAL_JSON_STRING_FIELD_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_path",
  "targetPath",
  "filename",
  "file",
  "content",
  "new_string",
  "newString",
  "new_text",
  "newText",
  "old_string",
  "oldString",
  "old_text",
  "oldText",
  "command",
  "description",
  "title",
  "pattern",
  "replacement",
  // ExitPlanMode's original is in the plan field. After placing it in the half-finished JSON, the card and
  // The details can start from the first chunk rather than waiting for input_end to make them appear suddenly.
  "plan",
  // CreateWorkflow screenshots and names: streaming draft
  // When the model is still writing the script, make the half-finished script stand out; it must be previewed starting from the first chunk.
  "name",
  "script",
] as const;

export function appendOrvletStreamingToolInputDelta(
  state: OrvletStreamingToolInputState | undefined,
  delta: string,
): OrvletStreamingToolInputState {
  return {
    ...state,
    deltaCount: (state?.deltaCount ?? 0) + 1,
    rawInput: `${state?.rawInput ?? ""}${delta}`,
  };
}

export function buildOrvletStreamingToolInputPreview(
  rawInput: string,
  completeInput?: unknown,
): OrvletStreamingToolInputPreview {
  if (completeInput !== undefined) {
    return {
      complete: true,
      input: completeInput,
      rawInput,
    };
  }

  const parsed = parseCompleteJson(rawInput);
  if (parsed.ok) {
    return {
      complete: true,
      input: parsed.value,
      rawInput,
    };
  }

  return {
    complete: false,
    input: readPartialJsonObjectPreview(rawInput) ?? {},
    rawInput,
  };
}

export function shouldMaterializeOrvletStreamingToolInputPreview(
  state: OrvletStreamingToolInputState,
  options: {
    mode?: OrvletStreamingToolInputPreviewMode;
    now?: number;
    toolName?: string;
  } = {},
): boolean {
  if (options.mode === "background-summary") {
    return false;
  }
  const deltaCount = state.deltaCount ?? 0;
  if (deltaCount <= ORVLET_ACTIVE_STREAMING_TOOL_INPUT_EAGER_DELTA_COUNT) {
    return true;
  }
  const lastPreviewAt = state.lastPreviewAt ?? 0;
  if (isOrvletFileStreamingToolInputPreviewTool(options.toolName)) {
    // The performance repair: Write/Edit The Half JSON It will trigger full content recovery and line-up diff.
    // The big day chunk You can’t turn around a second window, otherwise the faster the model comes out, UI Updates are increasingly frequent.
    return (
      (options.now ?? Date.now()) - lastPreviewAt >=
      ORVLET_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS
    );
  }
  const lastPreviewRawInputLength = state.lastPreviewRawInputLength ?? 0;
  const rawGrowth = state.rawInput.length - lastPreviewRawInputLength;
  if (rawGrowth >= ORVLET_ACTIVE_STREAMING_TOOL_INPUT_PREVIEW_MIN_RAW_GROWTH) {
    return true;
  }
  const intervalElapsed =
    (options.now ?? Date.now()) - lastPreviewAt >=
    ORVLET_ACTIVE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS;
  if (!intervalElapsed) {
    return false;
  }
  // Performance Repair: Big Write/Edit Parameters are usually provider using 4KB Right to slow chunk to push.
  // If the budget is time, active The task remains each chunk Analysis of cumulative JSON; Changes over the small input range raw growth and control.
  return state.rawInput.length <= ORVLET_ACTIVE_STREAMING_TOOL_INPUT_TIME_BUDGET_MAX_RAW_INPUT;
}

export function isOrvletFileStreamingToolInputPreviewTool(toolName?: string): boolean {
  const normalized = toolName?.trim().toLowerCase();
  return normalized === "write" || normalized === "edit";
}

export function markOrvletStreamingToolInputPreviewMaterialized(
  state: OrvletStreamingToolInputState,
  now = Date.now(),
): void {
  state.lastPreviewAt = now;
  state.lastPreviewRawInputLength = state.rawInput.length;
}

function parseCompleteJson(value: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(value) as unknown };
  } catch {
    return { ok: false };
  }
}

function readPartialJsonObjectPreview(rawInput: string): Record<string, string> | null {
  const preview: Record<string, string> = {};
  for (const key of PARTIAL_JSON_STRING_FIELD_KEYS) {
    const value = readPartialJsonStringField(rawInput, key);
    if (value !== undefined) {
      preview[key] = value;
    }
  }
  // Any other top-level string argument (an MCP App tool names its own arguments, row 1960).
  for (const [key, value] of readTopLevelPartialStringFields(rawInput)) {
    if (!(key in preview)) preview[key] = value;
  }
  return Object.keys(preview).length > 0 ? preview : null;
}

/** Reads one JSON string starting at the opening quote; the text is the raw (still escaped) body. */
function scanJsonString(raw: string, quoteIndex: number): { body: string; closed: boolean; end: number } {
  let body = "";
  let escaped = false;
  for (let index = quoteIndex + 1; index < raw.length; index += 1) {
    const char = raw[index] ?? "";
    if (escaped) {
      body += `\\${char}`;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      return { body, closed: true, end: index + 1 };
    } else {
      body += char;
    }
  }
  return { body: escaped ? `${body}\\` : body, closed: false, end: raw.length };
}

/** Top-level `"key": "text"` pairs of a possibly unfinished JSON object, the last text possibly cut short. */
function readTopLevelPartialStringFields(raw: string): [string, string][] {
  const fields: [string, string][] = [];
  let depth = 0;
  let index = 0;
  while (index < raw.length) {
    const char = raw[index] ?? "";
    if (char === "{" || char === "[") {
      depth += 1;
      index += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      index += 1;
    } else if (char === '"') {
      const scanned = scanJsonString(raw, index);
      index = scanned.end;
      if (depth !== 1 || !scanned.closed) continue;
      const after = /^\s*:\s*/.exec(raw.slice(index));
      if (!after || raw[index + after[0].length] !== '"') continue;
      const value = scanJsonString(raw, index + after[0].length);
      index = value.end;
      let key: string;
      try {
        key = JSON.parse(`"${scanned.body}"`) as string;
      } catch {
        continue;
      }
      fields.push([key, decodeJsonStringSegment(value.body, value.closed)]);
    } else {
      index += 1;
    }
  }
  return fields;
}

function readPartialJsonStringField(rawInput: string, key: string): string | undefined {
  const match = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"`).exec(rawInput);
  if (!match) {
    return undefined;
  }

  let encoded = "";
  let escaped = false;
  let closed = false;
  for (let index = match.index + match[0].length; index < rawInput.length; index += 1) {
    const char = rawInput[index] ?? "";
    if (escaped) {
      encoded += `\\${char}`;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      closed = true;
      break;
    }
    encoded += char;
  }
  if (escaped) {
    encoded += "\\";
  }

  return decodeJsonStringSegment(encoded, closed);
}

function decodeJsonStringSegment(encoded: string, closed: boolean): string {
  const normalized = closed ? encoded : trimDanglingJsonEscape(encoded);
  try {
    return JSON.parse(`"${normalized}"`) as string;
  } catch {
    return decodeJsonStringSegmentBestEffort(normalized);
  }
}

function trimDanglingJsonEscape(value: string): string {
  return value.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/\\$/, "");
}

function decodeJsonStringSegmentBestEffort(value: string): string {
  return value
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
