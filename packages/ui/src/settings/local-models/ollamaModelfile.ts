/** Bounded Ollama Modelfile import/export for the fields a local Engine preset can represent. */
import {
  orvletEnginePresetSchema,
  type OrvletEnginePreset,
} from "@orvlet/shared/orvlet-engine-runtime";

export const OLLAMA_MODELFILE_MAX_BYTES = 64 * 1024;

const PARAMETER_FIELDS = {
  temperature: "temperature",
  top_p: "topP",
  top_k: "topK",
  min_p: "minP",
  repeat_penalty: "repetitionPenalty",
  seed: "seed",
  num_ctx: "contextTokens",
  num_predict: "maxTokens",
} as const;

const MAX_SYSTEM_PROMPT_BYTES = 48 * 1024;
const MAX_STOP_SEQUENCES = 16;
const MAX_STOP_SEQUENCE_BYTES = 1024;

export type OllamaModelfileResult<T> = { value: T } | { error: string };

export type OllamaModelfilePreset = Pick<
  OrvletEnginePreset,
  | "model"
  | "temperature"
  | "topP"
  | "topK"
  | "minP"
  | "repetitionPenalty"
  | "seed"
  | "contextTokens"
  | "maxTokens"
  | "stopSequences"
  | "systemPrompt"
>;

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

function readValue(
  source: string,
  lines: readonly string[],
  lineIndex: number,
): OllamaModelfileResult<{ value: string; lastLineIndex: number }> {
  const raw = source.trimStart();
  if (raw.startsWith('"""')) {
    const openingRemainder = raw.slice(3);
    const inlineEnd = openingRemainder.indexOf('"""');
    if (inlineEnd >= 0) {
      if (openingRemainder.slice(inlineEnd + 3).trim()) {
        return { error: `Line ${lineIndex + 1}: unexpected text after a triple-quoted value.` };
      }
      return { value: { value: openingRemainder.slice(0, inlineEnd), lastLineIndex: lineIndex } };
    }

    const parts = [openingRemainder];
    for (let at = lineIndex + 1; at < lines.length; at += 1) {
      const close = lines[at]!.indexOf('"""');
      if (close < 0) {
        parts.push(lines[at]!);
        continue;
      }
      if (lines[at]!.slice(close + 3).trim()) {
        return { error: `Line ${at + 1}: unexpected text after a triple-quoted value.` };
      }
      parts.push(lines[at]!.slice(0, close));
      return { value: { value: parts.join("\n"), lastLineIndex: at } };
    }
    return { error: `Line ${lineIndex + 1}: the triple-quoted value is not closed.` };
  }

  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"')) {
      return { error: `Line ${lineIndex + 1}: the quoted value is not closed.` };
    }
    return { value: { value: raw.slice(1, -1), lastLineIndex: lineIndex } };
  }

  return { value: { value: raw.trimEnd(), lastLineIndex: lineIndex } };
}

function validTextValue(value: string, label: string, maxBytes: number): string | null {
  if (!value || value.includes("\0")) return `${label} must not be empty or contain NUL.`;
  if (utf8Length(value) > maxBytes) return `${label} is too large.`;
  return null;
}

function validateParsedPreset(
  value: Record<string, unknown>,
): OllamaModelfileResult<OllamaModelfilePreset> {
  const parsed = orvletEnginePresetSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      error: `${issue?.path.join(".") || "Modelfile"}: ${issue?.message || "invalid value"}`,
    };
  }
  return { value: parsed.data };
}

/** Parse only directives that map losslessly to an Engine preset. Unknown fields fail closed. */
export function parseOllamaModelfile(
  input: string,
  availableModelIds: readonly string[],
): OllamaModelfileResult<OllamaModelfilePreset> {
  if (utf8Length(input) > OLLAMA_MODELFILE_MAX_BYTES) {
    return { error: "The Modelfile is larger than 64 KiB." };
  }
  if (input.includes("\0")) return { error: "The Modelfile contains NUL." };

  const lines = input
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n?/gu, "\n")
    .split("\n");
  const candidate: Record<string, unknown> = {};
  const setParameters = new Set<string>();
  let sawFrom = false;
  let sawSystem = false;
  let stops: string[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const directive = /^([A-Za-z]+)(?:\s+(.*))?$/u.exec(trimmed);
    if (!directive) return { error: `Line ${lineIndex + 1}: invalid directive.` };
    const instruction = directive[1]!.toUpperCase();
    const rest = directive[2] ?? "";

    if (instruction === "FROM") {
      if (sawFrom) return { error: `Line ${lineIndex + 1}: only one FROM directive is supported.` };
      const parsed = readValue(rest, lines, lineIndex);
      if (!("value" in parsed)) return parsed;
      const model = parsed.value.value.trim();
      if (!model) return { error: `Line ${lineIndex + 1}: FROM needs a model id.` };
      if (!availableModelIds.includes(model)) {
        return { error: `FROM '${model}' is not a chat model available on this Mac.` };
      }
      candidate.model = model;
      sawFrom = true;
      lineIndex = parsed.value.lastLineIndex;
      continue;
    }

    if (instruction === "SYSTEM") {
      if (sawSystem)
        return { error: `Line ${lineIndex + 1}: only one SYSTEM directive is supported.` };
      const parsed = readValue(rest, lines, lineIndex);
      if (!("value" in parsed)) return parsed;
      const issue = parsed.value.value
        ? validTextValue(parsed.value.value, "SYSTEM", MAX_SYSTEM_PROMPT_BYTES)
        : null;
      if (issue) return { error: `Line ${lineIndex + 1}: ${issue}` };
      if (parsed.value.value) candidate.systemPrompt = parsed.value.value;
      sawSystem = true;
      lineIndex = parsed.value.lastLineIndex;
      continue;
    }

    if (instruction === "PARAMETER") {
      const parameter = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/u.exec(rest);
      if (!parameter)
        return { error: `Line ${lineIndex + 1}: PARAMETER needs a supported name and value.` };
      const key = parameter[1]!.toLowerCase();
      const parsed = readValue(parameter[2]!, lines, lineIndex);
      if (!("value" in parsed)) return parsed;
      const value = parsed.value.value;
      lineIndex = parsed.value.lastLineIndex;

      if (key === "stop") {
        const issue = validTextValue(value, "Stop sequence", MAX_STOP_SEQUENCE_BYTES);
        if (issue) return { error: `Line ${lineIndex + 1}: ${issue}` };
        if (stops.length >= MAX_STOP_SEQUENCES) {
          return { error: `At most ${MAX_STOP_SEQUENCES} stop sequences are supported.` };
        }
        stops.push(value);
        continue;
      }

      const field = PARAMETER_FIELDS[key as keyof typeof PARAMETER_FIELDS];
      if (!field) return { error: `Line ${lineIndex + 1}: PARAMETER '${key}' is not supported.` };
      if (setParameters.has(key))
        return { error: `Line ${lineIndex + 1}: PARAMETER '${key}' is repeated.` };
      setParameters.add(key);
      const number = Number(value);
      if (!value.trim() || !Number.isFinite(number)) {
        return { error: `Line ${lineIndex + 1}: PARAMETER '${key}' must be a finite number.` };
      }
      candidate[field] = number;
      continue;
    }

    return {
      error: `Line ${lineIndex + 1}: ${instruction} cannot be represented by an Orvlet preset.`,
    };
  }

  if (!sawFrom) return { error: "The Modelfile needs one FROM directive." };
  if (stops.length > 0) candidate.stopSequences = stops;
  return validateParsedPreset(candidate);
}

function quoteModelfileValue(value: string): OllamaModelfileResult<string> {
  if (value.includes("\0")) return { error: "Modelfile values must not contain NUL." };
  if (value.includes("\r")) return { error: "Modelfile values must use LF line endings." };
  if (value.includes('"""'))
    return { error: "A Modelfile value cannot contain the triple-quote delimiter." };
  if (value.includes("\n") || value.startsWith(" ") || value.endsWith(" ")) {
    return { value: `"""${value}"""` };
  }
  return { value: `"${value}"` };
}

/** Render the representable preset fields as an Ollama Modelfile and `/api/show` parameters text. */
export function renderOllamaModelfile(
  input: OrvletEnginePreset,
): OllamaModelfileResult<{ modelfile: string; parameters: string }> {
  const parsed = orvletEnginePresetSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `${issue?.path.join(".") || "Preset"}: ${issue?.message || "invalid value"}` };
  }
  const preset = parsed.data;
  const parameters: string[] = [];
  const numeric = [
    ["temperature", preset.temperature],
    ["top_p", preset.topP],
    ["top_k", preset.topK],
    ["min_p", preset.minP],
    ["repeat_penalty", preset.repetitionPenalty],
    ["seed", preset.seed],
    ["num_ctx", preset.contextTokens],
    ["num_predict", preset.maxTokens],
  ] as const;
  for (const [name, value] of numeric) if (value !== undefined) parameters.push(`${name} ${value}`);
  for (const stop of preset.stopSequences ?? []) {
    const quoted = quoteModelfileValue(stop);
    if (!("value" in quoted)) return quoted;
    parameters.push(`stop ${quoted.value}`);
  }

  const from = preset.model.trim();
  if (!from || from.includes("\r") || from.includes("\n") || from.includes("\0")) {
    return { error: "The preset needs a one-line local model id." };
  }
  const fromValue = /\s/u.test(from) ? `"${from}"` : from;
  const lines = [`FROM ${fromValue}`, ...parameters.map((parameter) => `PARAMETER ${parameter}`)];
  if (preset.systemPrompt) {
    if (utf8Length(preset.systemPrompt) > MAX_SYSTEM_PROMPT_BYTES)
      return { error: "SYSTEM is too large." };
    const quoted = quoteModelfileValue(preset.systemPrompt);
    if (!("value" in quoted)) return quoted;
    lines.push(`SYSTEM ${quoted.value}`);
  }
  return { value: { modelfile: `${lines.join("\n")}\n`, parameters: parameters.join("\n") } };
}
