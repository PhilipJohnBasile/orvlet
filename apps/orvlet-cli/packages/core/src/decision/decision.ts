// Typed decisions through any configured provider (specs/typed-decisions.md): the pure half.
// Option validation, the model request and exact reply parsing. No I/O; the runtime call lives in
// runtime/methods/decision.ts.

import type { JsonSchema, ModelInputMessage } from "@orvlet/contracts";
import { readTokenConfidenceMetadata } from "@orvlet/shared/confidence-calibration";

export const DECISION_QUERY_SOURCE = "typed_decision";
export const DECISION_QUESTION_MAX_CHARS = 32 * 1024;
export const DECISION_CONTEXT_MAX_CHARS = 256 * 1024;
export const DECISION_OPTION_MAX_BYTES = 1024;
export const DECISION_MIN_OPTIONS = 2;
export const DECISION_MAX_OPTIONS = 64;
export const DECISION_MAX_IMAGES = 4;
export const DECISION_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const DECISION_MAX_OUTPUT_TOKENS = 1_024;
export const DECISION_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export type DecisionOptions =
  | { type: "enum"; values: unknown[] }
  | { type: "boolean" }
  | { type: "integer"; minimum: number; maximum: number }
  | { type: "number"; minimum: number; maximum: number; step: number };

export interface DecisionImage {
  mediaType: string;
  /** A `data:<mediaType>;base64,…` URL. */
  dataUrl: string;
}

export interface DecisionRequest {
  question: string;
  options: DecisionOptions;
  context?: string;
  images?: DecisionImage[];
}

export type DecisionFailureCode =
  | "invalid_request"
  | "images_not_supported"
  | "no_model"
  | "model_error"
  | "invalid_reply";

export type DecisionResult =
  | {
      status: "decided";
      choice: unknown;
      index: number;
      model: { providerId: string; modelId: string };
      /** Whether the provider was asked to enforce the answer schema. */
      constrained: boolean;
      /** Probability of the choice when the model host reports one (the Orvlet Engine); a provider reply carries none. */
      confidence?: number;
    }
  | { status: "failed"; code: DecisionFailureCode; message: string };

/**
 * The confidence a provider's metadata carries for this decision, when it carries one.
 * `undefined` means the provider reported none and no number is invented (row 2608).
 */
export function decisionConfidence(providerMetadata: unknown): number | undefined {
  return readTokenConfidenceMetadata(providerMetadata)?.confidence;
}

export class DecisionRequestError extends Error {
  constructor(
    message: string,
    readonly code: DecisionFailureCode = "invalid_request",
  ) {
    super(message);
    this.name = "DecisionRequestError";
  }
}

/** Canonical JSON: sorted object keys, no spaces. Throws for values JSON cannot express. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new DecisionRequestError("Options must be finite numbers.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new DecisionRequestError("Options must be JSON values.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decimalsOf(step: number): number {
  const text = String(step);
  if (text.includes("e-")) return Number(text.split("e-")[1]);
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

function countRange(minimum: number, maximum: number, step: number): number {
  return Math.floor((maximum - minimum) / step + 1e-9) + 1;
}

/** The option values of a validated set, in order. Throws `DecisionRequestError` with the reason. */
export function expandDecisionOptions(options: unknown): unknown[] {
  if (!isRecord(options)) throw new DecisionRequestError("options must be an object with a type.");
  const type = options.type;
  if (type === "boolean") {
    if (Object.keys(options).length !== 1) throw new DecisionRequestError("Boolean options take no other field.");
    return [true, false];
  }
  if (type === "enum") {
    const values = options.values;
    if (!Array.isArray(values)) throw new DecisionRequestError("Enum options need a values array.");
    if (Object.keys(options).some((key) => key !== "type" && key !== "values"))
      throw new DecisionRequestError("Enum options take only type and values.");
    checkCount(values.length);
    const seen = new Set<string>();
    for (const value of values) {
      const canonical = canonicalJson(value);
      if (new TextEncoder().encode(canonical).length > DECISION_OPTION_MAX_BYTES)
        throw new DecisionRequestError(`Each option is at most ${DECISION_OPTION_MAX_BYTES} bytes of JSON.`);
      if (seen.has(canonical)) throw new DecisionRequestError(`The option ${canonical} is listed twice.`);
      seen.add(canonical);
    }
    return [...values];
  }
  if (type === "integer") {
    const { minimum, maximum } = options;
    if (Object.keys(options).some((key) => !["type", "minimum", "maximum"].includes(key)))
      throw new DecisionRequestError("Integer options take only type, minimum and maximum.");
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum))
      throw new DecisionRequestError("Integer options need integer minimum and maximum.");
    const min = minimum as number;
    const max = maximum as number;
    if (max < min) throw new DecisionRequestError("maximum must not be below minimum.");
    checkCount(max - min + 1);
    return Array.from({ length: max - min + 1 }, (_, index) => min + index);
  }
  if (type === "number") {
    const { minimum, maximum, step } = options;
    if (Object.keys(options).some((key) => !["type", "minimum", "maximum", "step"].includes(key)))
      throw new DecisionRequestError("Number options take only type, minimum, maximum and step.");
    if (![minimum, maximum, step].every((value) => typeof value === "number" && Number.isFinite(value)))
      throw new DecisionRequestError("Number options need finite minimum, maximum and step.");
    const min = minimum as number;
    const max = maximum as number;
    const stepValue = step as number;
    if (stepValue <= 0) throw new DecisionRequestError("step must be above 0.");
    if (max < min) throw new DecisionRequestError("maximum must not be below minimum.");
    const decimals = decimalsOf(stepValue);
    if (decimals > 6) throw new DecisionRequestError("step has at most 6 decimals.");
    const count = countRange(min, max, stepValue);
    checkCount(count);
    return Array.from({ length: count }, (_, index) => Number((min + index * stepValue).toFixed(decimals)));
  }
  throw new DecisionRequestError("options.type must be enum, boolean, integer or number.");
}

function checkCount(count: number): void {
  if (count < DECISION_MIN_OPTIONS || count > DECISION_MAX_OPTIONS)
    throw new DecisionRequestError(
      `A decision needs ${DECISION_MIN_OPTIONS} to ${DECISION_MAX_OPTIONS} options (got ${count}).`,
    );
}

/** Validates the whole request and returns the option values. */
export function validateDecisionRequest(request: DecisionRequest): unknown[] {
  if (typeof request.question !== "string" || !request.question.trim())
    throw new DecisionRequestError("The question is empty.");
  if (request.question.length > DECISION_QUESTION_MAX_CHARS)
    throw new DecisionRequestError(`The question is longer than ${DECISION_QUESTION_MAX_CHARS} characters.`);
  if (request.context !== undefined) {
    if (typeof request.context !== "string") throw new DecisionRequestError("context must be text.");
    if (request.context.length > DECISION_CONTEXT_MAX_CHARS)
      throw new DecisionRequestError(`The context is longer than ${DECISION_CONTEXT_MAX_CHARS} characters.`);
  }
  const images = request.images ?? [];
  if (images.length > DECISION_MAX_IMAGES)
    throw new DecisionRequestError(`A decision takes at most ${DECISION_MAX_IMAGES} images.`);
  for (const image of images) {
    if (!(DECISION_IMAGE_MEDIA_TYPES as readonly string[]).includes(image.mediaType))
      throw new DecisionRequestError(`Images must be PNG, JPEG, GIF or WebP (got ${image.mediaType}).`);
    const prefix = `data:${image.mediaType};base64,`;
    if (!image.dataUrl.startsWith(prefix)) throw new DecisionRequestError("Each image must be a base64 data URL.");
    const bytes = Math.floor(((image.dataUrl.length - prefix.length) * 3) / 4);
    if (bytes > DECISION_IMAGE_MAX_BYTES)
      throw new DecisionRequestError(`Each image is at most ${DECISION_IMAGE_MAX_BYTES / (1024 * 1024)} MiB.`);
  }
  return expandDecisionOptions(request.options);
}

export const DECISION_SYSTEM_INSTRUCTION = [
  "You make one decision.",
  'Reply with exactly one JSON object of the form {"answer": <value>} and nothing else.',
  "<value> must be one of the listed options, written exactly as listed (as JSON).",
  "Do not explain, do not add other keys, do not wrap the object in text.",
].join(" ");

/** The JSON schema a structured-output provider enforces. */
export function decisionResponseSchema(values: readonly unknown[]): JsonSchema {
  return {
    type: "object",
    properties: { answer: { enum: [...values] } },
    required: ["answer"],
    additionalProperties: false,
  } as JsonSchema;
}

/** The messages of one decision request (system instruction, then context, question, options, images). */
export function buildDecisionMessages(request: DecisionRequest, values: readonly unknown[]): ModelInputMessage[] {
  const lines: string[] = [];
  if (request.context?.trim()) lines.push("Context:", request.context.trim(), "");
  lines.push("Question:", request.question.trim(), "", "Options (JSON):");
  values.forEach((value, index) => lines.push(`${index + 1}. ${canonicalJson(value)}`));
  lines.push("", 'Answer with {"answer": <one option>}.');
  const text = lines.join("\n");
  const images = request.images ?? [];
  const user: ModelInputMessage =
    images.length === 0
      ? { role: "user", content: text }
      : {
          role: "user",
          content: [
            { type: "text", text },
            ...images.map((image) => ({ type: "image" as const, mediaType: image.mediaType, dataUrl: image.dataUrl })),
          ],
        };
  return [{ role: "system", content: DECISION_SYSTEM_INSTRUCTION }, user];
}

/**
 * Parses the reply exactly (specs/typed-decisions.md, "Validation"). Returns the index of the
 * chosen option, or a failure naming the reply's start. Never guesses.
 */
export function parseDecisionReply(
  reply: string,
  values: readonly unknown[],
): { ok: true; index: number } | { ok: false; message: string } {
  let text = reply.replace(/<think>[\s\S]*?<\/think>/giu, "").trim();
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu.exec(text);
  if (fence) text = fence[1]!.trim();
  const preview = reply.trim().slice(0, 200);
  const invalid = (reason: string) => ({ ok: false as const, message: `${reason} Reply: ${JSON.stringify(preview)}` });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid("The model did not answer with a JSON object.");
  }
  if (!isRecord(parsed)) return invalid("The model did not answer with a JSON object.");
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "answer") return invalid('The answer object must have exactly one key, "answer".');
  let canonical: string;
  try {
    canonical = canonicalJson(parsed.answer);
  } catch {
    return invalid("The answer is not a JSON value.");
  }
  const index = values.findIndex((value) => canonicalJson(value) === canonical);
  if (index < 0) return invalid("The answer is not one of the options.");
  return { ok: true, index };
}

export const DECIDE_USAGE = "Usage: /decide <question> -- <option> | <option> [| …]  or  /decide <question> -- yes/no";

/** Context longer than this (characters) is the experimental long-context path (row 2608). */
export const DECISION_EXPERIMENTAL_CONTEXT_CHARS = 32 * 1024;

/**
 * The experimental paths a decision used (row 2608, specs/typed-decisions.md "Experimental inputs"): image input and
 * context longer than {@link DECISION_EXPERIMENTAL_CONTEXT_CHARS}. Empty when the decision used neither.
 */
export function decisionExperimentalPaths(input: { imageCount?: number; contextChars?: number }): string[] {
  const paths: string[] = [];
  if ((input.imageCount ?? 0) > 0) paths.push("image input");
  if ((input.contextChars ?? 0) > DECISION_EXPERIMENTAL_CONTEXT_CHARS) paths.push("long context");
  return paths;
}

/** One-line form of a result, for the `/decide` notice row and the turn's summary. */
export function formatDecisionResult(
  result: DecisionResult,
  question?: string,
  used?: { imageCount?: number; contextChars?: number },
): string {
  if (result.status === "failed") return `Decision failed: ${result.message}`;
  const choice = typeof result.choice === "string" ? result.choice : canonicalJson(result.choice);
  const subject = question?.trim() ? ` on "${question.trim().slice(0, 120)}"` : "";
  const line = `Decision${subject}: ${choice} (${result.model.providerId}/${result.model.modelId})`;
  const experimental = decisionExperimentalPaths(used ?? {});
  if (experimental.length === 0) return line;
  // The provider path reports no probability, so the note says so instead of inventing a confidence.
  const confidence = result.confidence === undefined ? "no confidence reported by this provider" : `confidence ${(result.confidence * 100).toFixed(1)}%`;
  return `${line} [experimental: ${experimental.join(" and ")}; ${confidence}]`;
}

export type DecideCommand =
  | { question: string; options: DecisionOptions; context?: string }
  | { error: string }
  /** `/classify` (specs/content-policy-classification.md) runs through the same local-turn path. */
  | { classify: { policyPath: string; text: string } };

/**
 * `/decide <question> -- <option> | <option> …` or `/decide <question> -- yes/no`. Returns null
 * when the input is not `/decide`, an error when it is malformed.
 */
export function parseDecideCommand(input: string): DecideCommand | null {
  const match = /^\/decide(?:\s+([\s\S]*))?$/u.exec(input.trim());
  if (!match) return null;
  const usage = DECIDE_USAGE;
  const supplied = match[1]?.trim() ?? "";
  const block = /\r?\n[ \t]*\r?\nContext:[ \t]*\r?\n/u.exec(supplied);
  const context = block ? supplied.slice(block.index + block[0].length) : undefined;
  const body = block ? supplied.slice(0, block.index) : supplied;
  const contextField = context === undefined ? {} : { context };
  const separator = body.lastIndexOf(" -- ");
  if (!body || separator < 0) return { error: usage };
  const question = body.slice(0, separator).trim();
  const optionText = body.slice(separator + 4).trim();
  if (!question || !optionText) return { error: usage };
  if (/^yes\s*\/\s*no$/iu.test(optionText)) return { question, options: { type: "boolean" }, ...contextField };
  const values = optionText.split("|").map((option) => option.trim());
  if (values.some((value) => !value)) return { error: `Every option needs text. ${usage}` };
  return { question, options: { type: "enum", values }, ...contextField };
}
