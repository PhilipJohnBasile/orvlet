import { z } from "zod";

const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const label = z.string().refine((value) => value.trim().length > 0 && bytes(value) <= 4096, {
  message: "Enter complete label prompts of at most 4 KiB each.",
});
export const orvletImageClassificationRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    model: z.string().refine((value) => value.trim().length > 0 && bytes(value) <= 256, {
      message: "Choose a local CLIP model in the Library and use it for embeddings.",
    }),
    image: z
      .object({
        mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
        dataBase64: z
          .string()
          .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
          .min(4)
          .max(Math.ceil((4 << 20) / 3) * 4)
          .refine((value) => value.length % 4 === 0, { message: "The image base64 is incomplete." })
          .refine(
            (value) =>
              (value.length / 4) * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0) <=
              4 << 20,
            { message: "Choose an image of at most 4 MiB." },
          ),
      })
      .strict(),
    labels: z
      .array(label)
      .min(2)
      .max(64)
      .refine((values) => values.reduce((sum, value) => sum + bytes(value), 0) <= 128 << 10, {
        message: "Label prompts together must fit within 128 KiB.",
      }),
  })
  .strict();
const prediction = z
  .object({
    index: z.number().int().min(0).max(63),
    label,
    logit: z.number().finite(),
    probability: z.number().finite().min(0).max(1),
    input_ids: z.array(z.number().int().min(0).max(262143)).min(2).max(77),
  })
  .strict();
export const orvletImageClassificationWireSchema = z
  .object({
    object: z.literal("image_classification"),
    model: orvletImageClassificationRequestSchema.shape.model,
    model_identity: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    scoring: z.literal("clip-trained-logit-softmax"),
    logit_scale: z.number().finite(),
    best_index: z.number().int().min(0).max(63),
    predictions: z.array(prediction).min(2).max(64),
    usage: z
      .object({
        prompt_tokens: z.number().int().min(4).max(4928),
        total_tokens: z.number().int().min(4).max(4928),
      })
      .strict(),
  })
  .strict();
export const orvletImageClassificationResultSchema = orvletImageClassificationWireSchema.extend({
  requestId: z.string().uuid(),
  elapsedMs: z.number().finite().nonnegative(),
});
export type OrvletImageClassificationRequest = z.infer<
  typeof orvletImageClassificationRequestSchema
>;
export type OrvletImageClassificationResult = z.infer<typeof orvletImageClassificationResultSchema>;
export type OrvletImageClassificationWire = z.infer<typeof orvletImageClassificationWireSchema>;

/** Candidate probabilities describe this prompt list; they are not calibrated truth scores. */
export function validateImageClassification(
  value: OrvletImageClassificationWire,
  expected: OrvletImageClassificationRequest,
): boolean {
  if (
    value.model !== expected.model ||
    value.predictions.length !== expected.labels.length ||
    value.usage.prompt_tokens !== value.usage.total_tokens ||
    value.predictions.reduce((sum, item) => sum + item.input_ids.length, 0) !==
      value.usage.prompt_tokens ||
    value.predictions.some(
      (item, index) => item.index !== index || item.label !== expected.labels[index],
    )
  )
    return false;
  const maximum = Math.max(...value.predictions.map((item) => item.logit));
  const terms = value.predictions.map((item) => Math.exp(item.logit - maximum));
  const sum = terms.reduce((total, term) => total + term, 0);
  const best = value.predictions.reduce((previous, item) =>
    item.logit > previous.logit ? item : previous,
  );
  return (
    Number.isFinite(Math.exp(value.logit_scale)) &&
    Math.exp(value.logit_scale) > 0 &&
    value.best_index === best.index &&
    Math.abs(value.predictions.reduce((total, item) => total + item.probability, 0) - 1) <= 1e-5 &&
    value.predictions.every(
      (item, index) => Math.abs(item.probability - terms[index]! / sum) <= 1e-5,
    )
  );
}
