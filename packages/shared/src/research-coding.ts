/**
 * Qualitative research coding (specs/qualitative-research-coding.md): the project file, the rubric
 * prompt and output contract, per-item coding records and the journal line. Pure and
 * runtime-validated; hashing, the model request and file access live in the CLI
 * (`orvlet research code`). Human labels are never part of any prompt.
 */
import { z } from "zod";
import { firstJsonObject } from "./json-object.js";

const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/u, "Use letters, digits, space, '.', '_' or '-'.");
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u, "Use a lowercase hexadecimal SHA-256.");

export const RESEARCH_CODING_REPORT_FORMAT = "orvlet.research-coding";
export const RESEARCH_CODING_JSON_PROTOCOL = 1 as const;
/** Per-model-request limit of one coding step (`specs/qualitative-research-coding.md`). */
export const RESEARCH_CODING_ITEM_TIMEOUT_MS = 300_000;
/** Bounded reply length: coded values are short JSON, never open-ended text. */
export const RESEARCH_CODING_MAX_OUTPUT_TOKENS = 1_024;
/** A code is uncertain below this confidence or when the model abstains. */
export const RESEARCH_CODING_UNCERTAIN_CONFIDENCE = 0.5;
/** Calibration split of the human-label comparison. */
export const RESEARCH_CODING_CALIBRATION_CONFIDENCE = 0.7;
export const ABSTAIN_VALUE = "abstain";

export const researchCodingLicenseSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    source: z.string().trim().min(1).max(500).optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type ResearchCodingLicense = z.infer<typeof researchCodingLicenseSchema>;

export const researchCodingItemSchema = z
  .object({
    id: idSchema,
    text: z.string().min(1).max(20_000).optional(),
    image: z.string().min(1).max(500).optional(),
    observation: z.string().min(1).max(4_000).optional(),
    note: z.string().min(1).max(2_000).optional(),
  })
  .strict()
  .refine((item) => (item.text === undefined) !== (item.image === undefined), {
    message: "An item needs exactly one of text or image.",
  });
export type ResearchCodingItem = z.infer<typeof researchCodingItemSchema>;

export const researchCodingCodeSchema = z
  .object({
    id: idSchema,
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(2_000),
    values: z.array(z.string().trim().min(1).max(80)).min(2).max(12),
  })
  .strict()
  .refine((code) => new Set(code.values).size === code.values.length, {
    message: "A code's values must be unique.",
  })
  .refine((code) => !code.values.some((value) => value.toLowerCase() === ABSTAIN_VALUE), {
    message: `A code's values must not contain "${ABSTAIN_VALUE}" (it is always allowed).`,
  });
export type ResearchCodingCode = z.infer<typeof researchCodingCodeSchema>;

export const researchCodingModelSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9 ._/-]*$/u, "Use <provider>/<model>."),
    weightsFile: z.string().min(1).max(500).optional(),
    weightsSha256: sha256Schema.optional(),
  })
  .strict();
export type ResearchCodingModel = z.infer<typeof researchCodingModelSchema>;

export const researchCodingProjectSchema = z
  .object({
    name: idSchema,
    corpus: z
      .object({
        license: researchCodingLicenseSchema,
        items: z.array(researchCodingItemSchema).min(1).max(500),
      })
      .strict()
      .refine((corpus) => new Set(corpus.items.map((item) => item.id)).size === corpus.items.length, {
        message: "Item ids must be unique.",
      }),
    rubric: z
      .object({
        instructions: z.string().min(1).max(8_000),
        codes: z.array(researchCodingCodeSchema).min(1).max(30),
      })
      .strict()
      .refine((rubric) => new Set(rubric.codes.map((code) => code.id)).size === rubric.codes.length, {
        message: "Code ids must be unique.",
      }),
    model: researchCodingModelSchema,
    labels: z.string().min(1).max(500).optional(),
    images: z.enum(["vision", "observations"]).default("vision"),
    temperature: z.number().min(0).max(2).default(0),
  })
  .strict();
export type ResearchCodingProject = z.infer<typeof researchCodingProjectSchema>;

/** One held-out human label (JSON lines file, never sent to the model). */
export const researchCodingLabelSchema = z
  .object({
    item: idSchema,
    code: idSchema,
    value: z.string().min(1).max(80),
    rater: z.string().trim().min(1).max(80),
    note: z.string().min(1).max(2_000).optional(),
  })
  .strict();
export type ResearchCodingLabel = z.infer<typeof researchCodingLabelSchema>;

export const codingValueSchema = z
  .object({
    value: z.string().min(1).max(80),
    confidence: z.number().min(0).max(1),
    evidence: z.string().max(2_000),
  })
  .strict();
export type CodingValue = z.infer<typeof codingValueSchema>;

export type CodingModality = "text" | "image" | "observation";

export type CodingFailureReason =
  | "parse"
  | "invalid-value"
  | "unsupported-modality"
  | "missing-observation"
  | "provider"
  | "offline"
  | "timeout"
  | "cancelled";

const researchCodingEntryShape = {
  id: idSchema,
  sourceSha256: sha256Schema,
  modality: z.enum(["text", "image", "observation"]),
  /** Image items coded from their labelled local observation say so here. */
  codedFrom: z.enum(["observation"]).optional(),
  requestKey: sha256Schema,
  replySha256: sha256Schema.nullable(),
  codes: z.record(idSchema, codingValueSchema).nullable(),
  uncertain: z.boolean(),
  usage: z
    .object({
      promptTokens: z.number().int().nonnegative(),
      completionTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative(),
    })
    .strict()
    .nullable(),
  costUsd: z.number().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative(),
  status: z.enum(["coded", "failed"]),
  failure: z
    .object({
      reason: z.enum([
        "parse",
        "invalid-value",
        "unsupported-modality",
        "missing-observation",
        "provider",
        "offline",
        "timeout",
        "cancelled",
      ]),
      detail: z.string().max(2_000),
    })
    .strict()
    .optional(),
};

const entryIsConsistent = (entry: {
  status: string;
  codes: unknown;
  failure?: unknown;
}): boolean =>
  (entry.status === "coded" && entry.codes !== null && entry.failure === undefined) ||
  (entry.status === "failed" && entry.codes === null && entry.failure !== undefined);
const entryConsistencyMessage = {
  message: "A coded entry has codes and no failure; a failed entry has a failure and no codes.",
};

/**
 * One finished model request's outcome, kept as-is in the report and the journal. Report items are
 * exactly these entries, so a run restarted with the same journal reproduces the report.
 */
export const researchCodingEntrySchema = z
  .object(researchCodingEntryShape)
  .strict()
  .refine(entryIsConsistent, entryConsistencyMessage);
export type ResearchCodingEntry = z.infer<typeof researchCodingEntrySchema>;

/** The journal line appended before the next item is requested (`<report>.journal.jsonl`). */
export const researchCodingJournalEntrySchema = z
  .object({
    requestKey: sha256Schema,
    itemId: idSchema,
    codingIdentitySha256: sha256Schema,
    entry: researchCodingEntrySchema,
    recordedAt: z.string().min(1),
  })
  .strict();
export type ResearchCodingJournalEntry = z.infer<typeof researchCodingJournalEntrySchema>;

/** The fields that change what the model is asked; hashed into `codingIdentitySha256`. */
export interface CodingQuestionIdentity {
  corpusSha256: string;
  rubricSha256: string;
  modelId: string;
  weightsSha256: string | null;
  servedWeightsFile: string | null;
  images: "vision" | "observations";
  temperature: number;
  outputContractSha256: string;
}

export interface ResearchCodingIdentity {
  projectSha256: string;
  corpusSha256: string;
  rubricSha256: string;
  labelsSha256: string | null;
  license: ResearchCodingLicense;
  model: {
    id: string;
    weightsSha256: string | null;
    declaredWeightsSha256: string | null;
    servedWeightsFile: string | null;
  };
  images: "vision" | "observations";
  temperature: number;
  outputContractSha256: string;
  cliVersion: string;
}

/** Canonical JSON (sorted keys, no whitespace) for identity hashes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function codingQuestion(question: CodingQuestionIdentity): string {
  return canonicalJson(question);
}

/**
 * The fixed output contract (the reply's shape). `values` lists each code's allowed values; the
 * reply must name every code exactly once.
 */
export function codingOutputContract(codes: readonly ResearchCodingCode[]): {
  contractText: string;
  jsonSchema: Record<string, unknown>;
} {
  const shape = codes.map((code) => `  "${code.id}": { "value": <one of ${code.values.map((value) => JSON.stringify(value)).join(", ")} or ${JSON.stringify(ABSTAIN_VALUE)}>, "confidence": <0..1>, "evidence": "<short quote or description from the item>" }`);
  const contractText = `Answer with one JSON object and nothing else:\n{\n  "codes": {\n${shape.join(",\n")}\n  }\n}\nEvery code above must appear exactly once. Use "value": ${JSON.stringify(ABSTAIN_VALUE)} when the item does not support a value, with a confidence of 0. "evidence" quotes or describes the part of the item that supports the value.`;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const code of codes) {
    properties[code.id] = {
      type: "object",
      additionalProperties: false,
      required: ["value", "confidence", "evidence"],
      properties: {
        value: { enum: [...code.values, ABSTAIN_VALUE] },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        evidence: { type: "string", maxLength: 2_000 },
      },
    };
    required.push(code.id);
  }
  const jsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["codes"],
    properties: {
      codes: { type: "object", additionalProperties: false, required, properties },
    },
  };
  return { contractText, jsonSchema };
}

export type CodingMessagePart = { type: "text"; text: string } | { type: "image"; mediaType: string; dataUrl: string };

export interface CodingRequestMessages {
  system: string;
  user: CodingMessagePart[];
}

/**
 * The rubric is the system message (instructions, then every code) plus the output contract; the
 * user message is the one item. Labels and other items are never included.
 */
export function codingRequestMessages(input: {
  project: Pick<ResearchCodingProject, "rubric">;
  item: ResearchCodingItem;
  modality: CodingModality;
  contractText: string;
  imageDataUrl?: { mediaType: string; dataUrl: string };
}): CodingRequestMessages {
  const { rubric } = input.project;
  const codeLines = rubric.codes.map(
    (code) =>
      `- ${code.id} — ${code.label}: ${code.description} Allowed values: ${code.values.map((value) => JSON.stringify(value)).join(", ")} or ${JSON.stringify(ABSTAIN_VALUE)}.`,
  );
  const system = `${rubric.instructions.trim()}\n\nCodes:\n${codeLines.join("\n")}\n\n${input.contractText}`;
  if (input.modality === "text") return { system, user: [{ type: "text", text: input.item.text! }] };
  if (input.modality === "observation") {
    return {
      system,
      user: [
        {
          type: "text",
          text: `Item ${input.item.id} (an image was observed locally; code this labelled observation, not the image itself):\n${input.item.observation!}`,
        },
      ],
    };
  }
  const image = input.imageDataUrl!;
  return {
    system,
    user: [
      {
        type: "text",
        text: `Item ${input.item.id}: code this image using the codes above.`,
      },
      { type: "image", mediaType: image.mediaType, dataUrl: image.dataUrl },
    ],
  };
}

export type CodingParseOutcome =
  | { ok: true; codes: Record<string, CodingValue> }
  | { ok: false; reason: "parse" | "invalid-value"; detail: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Parses one reply against the rubric. A reply that is not one JSON object with every code, or with
 * values/confidence/evidence of the wrong shape, fails with `parse`; a value outside a code's values
 * fails with `invalid-value` (the reply is still kept).
 */
export function parseCodingReply(
  reply: string,
  codes: readonly ResearchCodingCode[],
): CodingParseOutcome {
  const parsed = firstJsonObject(reply);
  if (parsed === null) return { ok: false, reason: "parse", detail: "the reply contains no JSON object" };
  if (!isRecord(parsed) || !isRecord(parsed.codes)) {
    return { ok: false, reason: "parse", detail: 'the reply has no "codes" object' };
  }
  const out: Record<string, CodingValue> = {};
  for (const code of codes) {
    const entry = parsed.codes[code.id];
    if (!isRecord(entry)) return { ok: false, reason: "parse", detail: `code "${code.id}" is missing` };
    const { value, confidence, evidence } = entry;
    if (typeof value !== "string" || typeof evidence !== "string") {
      return { ok: false, reason: "parse", detail: `code "${code.id}" needs string value and evidence` };
    }
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return { ok: false, reason: "parse", detail: `code "${code.id}" needs a confidence between 0 and 1` };
    }
    if (value !== ABSTAIN_VALUE && !code.values.includes(value)) {
      return {
        ok: false,
        reason: "invalid-value",
        detail: `code "${code.id}" has value ${JSON.stringify(value)}, not one of ${code.values.map((entry) => JSON.stringify(entry)).join(", ")}`,
      };
    }
    out[code.id] = { value, confidence, evidence };
  }
  const extras = Object.keys(parsed.codes).filter((key) => !codes.some((code) => code.id === key));
  if (extras.length > 0) return { ok: false, reason: "parse", detail: `unknown code(s) in the reply: ${extras.join(", ")}` };
  return { ok: true, codes: out };
}

/** Uncertain: any code below the confidence floor or abstaining. */
export function entryIsUncertain(codes: Record<string, CodingValue>): boolean {
  return Object.values(codes).some(
    (entry) => entry.value === ABSTAIN_VALUE || entry.confidence < RESEARCH_CODING_UNCERTAIN_CONFIDENCE,
  );
}

export function modalityOf(
  item: ResearchCodingItem,
  images: "vision" | "observations",
): CodingModality {
  if (item.text !== undefined) return "text";
  return images === "vision" ? "image" : "observation";
}

export type ResearchCodingJsonLine =
  | { protocol: typeof RESEARCH_CODING_JSON_PROTOCOL; type: "coding-started"; name: string; items: number; model: string; codingIdentitySha256: string }
  | { protocol: typeof RESEARCH_CODING_JSON_PROTOCOL; type: "item"; id: string; status: string; failure?: string }
  | {
      protocol: typeof RESEARCH_CODING_JSON_PROTOCOL;
      type: "coding-finished";
      report: string;
      reportSha256: string | null;
      exitCode: number;
      coded: number;
      failed: number;
      requestsSent: number;
    }
  | { protocol: typeof RESEARCH_CODING_JSON_PROTOCOL; type: "error"; message: string; exitCode: 2 };

export const researchCodingJsonLineSchema = z.discriminatedUnion("type", [
  z
    .object({
      protocol: z.literal(RESEARCH_CODING_JSON_PROTOCOL),
      type: z.literal("coding-started"),
      name: idSchema,
      items: z.number().int().nonnegative(),
      model: z.string().min(1),
      codingIdentitySha256: sha256Schema,
    })
    .strict(),
  z
    .object({
      protocol: z.literal(RESEARCH_CODING_JSON_PROTOCOL),
      type: z.literal("item"),
      id: idSchema,
      status: z.string().min(1),
      failure: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      protocol: z.literal(RESEARCH_CODING_JSON_PROTOCOL),
      type: z.literal("coding-finished"),
      report: z.string().min(1),
      reportSha256: sha256Schema.nullable(),
      exitCode: z.number().int().min(0).max(2),
      coded: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      requestsSent: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      protocol: z.literal(RESEARCH_CODING_JSON_PROTOCOL),
      type: z.literal("error"),
      message: z.string().min(1),
      exitCode: z.literal(2),
    })
    .strict(),
]);
