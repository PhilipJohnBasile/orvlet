// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0

export type DecisionContent = string | Record<string, unknown> | readonly unknown[];
export interface ChoiceQuestion<
  C extends Record<string, string | null> = Record<string, string | null>,
> {
  type: "choice";
  instructions: DecisionContent;
  criteria: C;
}
export interface NoulQuestion {
  type: "noul";
  instructions: DecisionContent;
  criteria?: { false?: string; true?: string };
}
export interface ScoreQuestion {
  type: "score";
  instructions: DecisionContent;
  criteria: readonly string[];
}
export type SystemOneQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;
export type SystemOneQuestions = Record<string, SystemOneQuestion>;
export interface ChoiceAnswer<K extends string = string> {
  type: "choice";
  choice: K;
  probabilities: Record<K, number>;
  confidence: number;
}
export interface NoulAnswer {
  type: "noul";
  noul: number;
}
export interface ScoreAnswer {
  type: "score";
  score: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
  confidence: number;
}
export type SystemOneAnswer<Q extends SystemOneQuestion = SystemOneQuestion> =
  Q extends ChoiceQuestion<infer C>
    ? ChoiceAnswer<Extract<keyof C, string>>
    : Q extends NoulQuestion
      ? NoulAnswer
      : ScoreAnswer;
export type SystemOneAnswers<Q extends SystemOneQuestions> = {
  [K in keyof Q]: SystemOneAnswer<Q[K]>;
};
export interface SystemOneCompute {
  shared_prefill_tokens: number;
  question_tokens: number;
  padding_tokens: number;
  forward_calls: number;
  batch_rows: number;
  candidate_logits: number;
}
export type SystemOneComputePrecision = "mlx_float32_floating_parameters" | "gguf_native";
export interface SystemOneMetadata {
  method: string;
  calibration: "uncalibrated";
  generations: number;
  prompt_revision?: string;
  temperature?: number;
  compute_precision?: SystemOneComputePrecision;
  compute?: SystemOneCompute;
  image_count?: number;
}
export interface SystemOneResult<Q extends SystemOneQuestions> {
  model: string;
  answers: SystemOneAnswers<Q>;
  usage: { input_tokens: number; output_tokens: number };
  orvlet?: SystemOneMetadata;
}
export interface SystemOneRequest<Q extends SystemOneQuestions> {
  model: string;
  state: DecisionContent;
  questions: Q;
  scoring?: "batched_candidate_logits";
  images?: readonly SystemOneImage[];
}
export type SystemOneImage = string | { url: string; detail?: "auto" | "low" | "high" };

export const choice = <const C extends Record<string, string | null>>(
  instructions: DecisionContent,
  criteria: C,
): ChoiceQuestion<C> => ({ type: "choice", instructions, criteria });
export const noul = (
  instructions: DecisionContent,
  criteria?: NoulQuestion["criteria"],
): NoulQuestion => ({
  type: "noul",
  instructions,
  ...(criteria === undefined ? {} : { criteria }),
});
export const score = (
  instructions: DecisionContent,
  criteria: readonly string[],
): ScoreQuestion => ({ type: "score", instructions, criteria });

export class OrvletSystemOneError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "OrvletSystemOneError";
  }
}
const fail = (message: string): never => {
  throw new OrvletSystemOneError("invalid_request", message);
};
const reserved = new Set(["__proto__", "constructor", "prototype"]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const validName = (value: string): boolean =>
  value.trim().length > 0 && new TextEncoder().encode(value).length <= 256 && !reserved.has(value);
const content = (value: unknown): boolean =>
  (typeof value === "string" && !!value.trim()) || isRecord(value) || Array.isArray(value);
const fields = (value: Record<string, unknown>, allowed: string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

/** Validate the wire snapshot, including JSON serializability, before any network request. */
export function encodeSystemOneRequest(request: SystemOneRequest<SystemOneQuestions>): string {
  let body: string;
  try {
    body = JSON.stringify(request);
  } catch {
    return fail("The decision request must be serializable JSON.");
  }
  if (!body || new TextEncoder().encode(body).byteLength > 40 * 1024 * 1024)
    return fail("The decision request exceeds 40 MiB including inline images.");
  const value: unknown = JSON.parse(body);
  const boundedNesting = (node: unknown, depth: number): boolean =>
    depth <= 64 &&
    (!(isRecord(node) || Array.isArray(node)) ||
      Object.values(node).every((child) => boundedNesting(child, depth + 1)));
  if (!boundedNesting(value, 0)) return fail("Decision JSON nesting exceeds 64 levels.");
  if (!isRecord(value) || !fields(value, ["model", "state", "questions", "scoring", "images"]))
    return fail("Unsupported request fields.");
  if (value.scoring !== undefined && value.scoring !== "batched_candidate_logits")
    return fail("Unsupported scoring mode.");
  let inlineCharacters = 0;
  if (value.images !== undefined) {
    if (!Array.isArray(value.images) || value.images.length < 1 || value.images.length > 16)
      return fail("Provide 1–16 inline images.");
    if (value.scoring !== undefined)
      return fail("Image decisions use exhaustive scoring; the native batch is text-only.");
    let total = 0;
    for (const image of value.images) {
      const url = typeof image === "string" ? image : isRecord(image) ? image.url : undefined;
      if (
        typeof url !== "string" ||
        (typeof image !== "string" &&
          (!isRecord(image) || !fields(image, ["url", "detail"]) ||
            (image.detail !== undefined && !["auto", "low", "high"].includes(String(image.detail)))))
      ) return fail("Each image needs an inline URL and a supported detail.");
      const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
      const data = match?.[2];
      if (!data || data.length % 4 !== 0) return fail("Images require supported base64 data URLs; remote URLs are not fetched.");
      inlineCharacters += data.length;
      const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
      if (bytes > 10 * 1024 * 1024) return fail("One image exceeds 10 MiB.");
      total += bytes;
      if (total > 24 * 1024 * 1024) return fail("The images exceed 24 MiB in total.");
    }
  }
  if (new TextEncoder().encode(body).byteLength - inlineCharacters > 64 * 1024)
    return fail("The decision request exceeds 64 KiB excluding only inline image data.");
  if (
    typeof value.model !== "string" ||
    !value.model.trim() ||
    new TextEncoder().encode(value.model).length > 2048
  )
    return fail("Choose an explicit model.");
  if (!content(value.state)) return fail("state must be a nonblank string, object or array.");
  if (!isRecord(value.questions)) return fail("questions must be a named object.");
  const entries = Object.entries(value.questions);
  if (entries.length < 1 || entries.length > 64) return fail("Provide 1–64 questions.");
  for (const [name, q] of entries) {
    if (
      !validName(name) ||
      !isRecord(q) ||
      !fields(q, ["type", "instructions", "criteria"]) ||
      !content(q.instructions)
    ) {
      return fail(`Invalid question ${name}.`);
    }
    if (q.type === "choice") {
      if (!isRecord(q.criteria)) return fail(`Question ${name} needs choice criteria.`);
      const options = Object.entries(q.criteria);
      if (
        options.length < 2 ||
        options.length > 26 ||
        options.some(([k, v]) => !validName(k) || (v !== null && typeof v !== "string"))
      ) {
        return fail(`Question ${name} needs 2–26 named choices with string or null descriptions.`);
      }
    } else if (q.type === "noul") {
      if (
        q.criteria !== undefined &&
        (!isRecord(q.criteria) ||
          !fields(q.criteria, ["false", "true"]) ||
          Object.values(q.criteria).some((v) => typeof v !== "string"))
      ) {
        return fail(`Question ${name} only accepts false/true descriptions.`);
      }
    } else if (q.type === "score") {
      if (
        !Array.isArray(q.criteria) ||
        q.criteria.length < 2 ||
        q.criteria.length > 26 ||
        q.criteria.some((v) => typeof v !== "string")
      ) {
        return fail(`Question ${name} needs 2–26 ordered descriptions.`);
      }
    } else return fail(`Question ${name} has an unsupported type.`);
  }
  return body;
}

/** Reject inconsistent replies instead of repairing or inventing probability evidence. */
export function decodeSystemOneResult<Q extends SystemOneQuestions>(
  value: unknown,
  request: SystemOneRequest<Q>,
): SystemOneResult<Q> {
  const invalid = (message: string): never => {
    throw new OrvletSystemOneError("invalid_response", message);
  };
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const probability = (v: unknown): v is number => finite(v) && v >= 0 && v <= 1;
  const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  const sameKeys = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(b).every((k) => Object.hasOwn(a, k));
  if (
    !isRecord(value) ||
    typeof value.model !== "string" ||
    !value.model.trim() ||
    !isRecord(value.answers) ||
    !sameKeys(value.answers, request.questions)
  ) {
    return invalid("The response does not cover exactly the requested questions.");
  }
  if (
    !isRecord(value.usage) ||
    !count(value.usage.input_tokens) ||
    !count(value.usage.output_tokens)
  )
    return invalid("Invalid token usage.");
  for (const [name, q] of Object.entries(request.questions)) {
    const a = value.answers[name];
    if (!isRecord(a) || a.type !== q.type) return invalid(`Wrong answer type for ${name}.`);
    if (q.type === "noul") {
      if (!probability(a.noul)) return invalid(`Invalid yes/no probability for ${name}.`);
      continue;
    }
    const criteria =
      q.type === "choice"
        ? q.criteria
        : Object.fromEntries(q.criteria.map((v, i) => [String(i), v]));
    if (!isRecord(a.probabilities) || !sameKeys(a.probabilities, criteria))
      return invalid(`Wrong probability labels for ${name}.`);
    const distribution = a.probabilities;
    const keys = Object.keys(criteria),
      ps = keys.map((key) => distribution[key]);
    if (
      !ps.every(probability) ||
      Math.abs((ps as number[]).reduce((sum, p) => sum + p, 0) - 1) > 1e-6
    )
      return invalid(`Invalid distribution for ${name}.`);
    const probs = ps as number[];
    let best = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i]! > probs[best]!) best = i;
    const entropy = -probs.reduce((sum, p) => sum + (p === 0 ? 0 : p * Math.log(p)), 0);
    const concentration = Math.max(0, Math.min(1, 1 - entropy / Math.log(probs.length)));
    // Other providers may use a separately trained confidence head. Only validate arithmetic
    // when the endpoint identifies either Orvlet scoring method.
    if (!probability(a.confidence)) return invalid(`Invalid confidence for ${name}.`);
    if (
      isRecord(value.orvlet) &&
      ["exhaustive_constrained_sequence", "batched_candidate_logits"].includes(
        String(value.orvlet.method),
      ) &&
      Math.abs(a.confidence - concentration) > 1e-6
    ) {
      return invalid(`Inconsistent distribution concentration for ${name}.`);
    }
    if (q.type === "choice") {
      if (a.choice !== keys[best])
        return invalid(`The selected choice is not the first maximum for ${name}.`);
    } else {
      const expected = probs.reduce((sum, p, i) => sum + i * p, 0);
      const legend = a.legend;
      if (
        !finite(a.score) ||
        Math.abs(a.score - expected) > 1e-6 ||
        !isRecord(legend) ||
        !sameKeys(legend, criteria) ||
        keys.some((k) => legend[k] !== criteria[k])
      ) {
        return invalid(`Invalid ordered score or legend for ${name}.`);
      }
    }
  }
  if (
    value.orvlet !== undefined &&
    (!isRecord(value.orvlet) ||
      typeof value.orvlet.method !== "string" ||
      !value.orvlet.method.trim() ||
      value.orvlet.calibration !== "uncalibrated" ||
      !count(value.orvlet.generations))
  ) {
    return invalid("Invalid Orvlet scoring metadata.");
  }
  const metadata = value.orvlet;
  if (isRecord(metadata)) {
    if (metadata.image_count !== undefined &&
      (!count(metadata.image_count) || metadata.image_count !== (request.images?.length ?? 0)))
      return invalid("Invalid image context receipt.");
    if (request.images?.length && metadata.method === "exhaustive_constrained_sequence" &&
      metadata.image_count !== request.images.length)
      return invalid("The endpoint did not report the requested image context.");
    if (
      metadata.prompt_revision !== undefined &&
      (typeof metadata.prompt_revision !== "string" || !metadata.prompt_revision.trim())
    )
      return invalid("Invalid prompt revision.");
    if (
      metadata.temperature !== undefined &&
      (!finite(metadata.temperature) || metadata.temperature <= 0)
    )
      return invalid("Invalid scoring temperature.");
    if (
      metadata.compute_precision !== undefined &&
      !["mlx_float32_floating_parameters", "gguf_native"].includes(
        String(metadata.compute_precision),
      )
    )
      return invalid("Invalid compute precision.");
    if (metadata.compute !== undefined) {
      const counters = [
        "shared_prefill_tokens",
        "question_tokens",
        "padding_tokens",
        "forward_calls",
        "batch_rows",
        "candidate_logits",
      ];
      if (
        !isRecord(metadata.compute) ||
        !sameKeys(metadata.compute, Object.fromEntries(counters.map((key) => [key, 0]))) ||
        counters.some((key) => !count((metadata.compute as Record<string, unknown>)[key]))
      )
        return invalid("Invalid compute counters.");
    }
    if (metadata.method === "batched_candidate_logits") {
      const compute = metadata.compute as SystemOneCompute | undefined;
      const candidates = Object.values(request.questions).reduce(
        (n, question) => n + (question.type === "noul" ? 2 : Object.keys(question.criteria).length),
        0,
      );
      if (
        !compute ||
        metadata.prompt_revision !== "orvlet-systemone-labels-v1" ||
        metadata.temperature !== 1 ||
        metadata.compute_precision === undefined ||
        metadata.generations !== 0 ||
        value.usage.output_tokens !== 0 ||
        compute.forward_calls < 1 ||
        compute.batch_rows < 1 ||
        compute.batch_rows > Object.keys(request.questions).length ||
        compute.candidate_logits !== candidates ||
        compute.shared_prefill_tokens + compute.question_tokens + compute.padding_tokens !==
          value.usage.input_tokens
      )
        return invalid("Inconsistent batched scoring receipt.");
    }
  }
  if (
    request.scoring === "batched_candidate_logits" &&
    (!isRecord(metadata) || metadata.method !== "batched_candidate_logits")
  )
    return invalid("The endpoint did not honor requested batched scoring.");
  return value as unknown as SystemOneResult<Q>;
}
