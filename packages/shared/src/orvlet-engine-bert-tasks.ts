import { z } from "zod";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const text = z.string().refine((value) => value.trim().length > 0 && bytes(value) <= 65_536, {
  message: "Enter nonempty text of at most 64 KiB.",
});
export const orvletBertTaskModelSchema = z
  .string()
  .startsWith("bert-task:/")
  .refine(
    (model) => {
      const path = model.slice("bert-task:".length);
      return (
        bytes(model) <= 2048 &&
        bytes(path) <= 2000 &&
        !Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      );
    },
    { message: "Choose an absolute local BERT task checkpoint folder." },
  );
const request = { requestId: z.string().uuid(), model: orvletBertTaskModelSchema, text };
export const orvletTextPredictionRequestSchema = z.discriminatedUnion("task", [
  z
    .object({
      ...request,
      task: z.literal("fill-mask"),
      text: text.refine(
        (value) => {
          const count = value.match(/\[MASK\]/g)?.length ?? 0;
          return count >= 1 && count <= 8;
        },
        { message: "Place 1–8 [MASK] tokens where words are missing." },
      ),
      topK: z.number().int().min(1).max(50),
    })
    .strict(),
  z.object({ ...request, task: z.literal("next-sentence"), textPair: text }).strict(),
  z.object({ ...request, task: z.literal("classify"), textPair: text.optional() }).strict(),
  z.object({ ...request, task: z.literal("detect-replaced") }).strict(),
]);
export const orvletBertWordSchema = z
  .object({
    token_id: z.number().int().min(0).max(262_143),
    token: z.string().min(1).max(65_536),
    logit: z.number().finite(),
    probability: z.number().finite().min(0).max(1),
    text: z.string().max(65_536),
  })
  .strict();
const mask = z
  .object({
    position: z.number().int().min(1).max(510),
    candidates: z.array(orvletBertWordSchema).min(1).max(50),
  })
  .strict();
const relationship = z
  .object({
    index: z.number().int().min(0).max(1),
    label: z.enum(["IsNext", "NotNext"]),
    logit: z.number().finite(),
    probability: z.number().finite().min(0).max(1),
  })
  .strict();
const classification = z
  .object({
    index: z.number().int().min(0).max(255),
    label: z.string().refine((value) => value.trim().length > 0 && bytes(value) <= 1024),
    logit: z.number().finite(),
    probability: z.number().finite().min(0).max(1),
  })
  .strict();
const classifier = {
  task: z.literal("classify"),
  classification_mode: z.enum(["single-label", "multi-label"]),
  predictions: z.array(classification).min(2).max(256),
};
const detection = z
  .object({
    position: z.number().int().min(0).max(511),
    token_id: z.number().int().min(0).max(262_143),
    token: z
      .string()
      .min(1)
      .refine((value) => bytes(value) <= 65_536),
    special: z.boolean(),
    logit: z.number().finite(),
    probability: z.number().finite().min(0).max(1),
  })
  .strict();
const discriminator = {
  task: z.literal("detect-replaced"),
  predictions: z.array(detection).min(3).max(512),
};
const execution = z
  .object({
    engine: z.literal("mlx-swift"),
    neural_device: z.literal("gpu"),
    precision: z.literal("float32"),
    preprocessing: z.literal("cpu"),
    postprocessing: z.literal("cpu"),
  })
  .strict();
const wire = {
  object: z.literal("encoder_prediction"),
  model: orvletBertTaskModelSchema,
  input_ids: z.array(z.number().int().min(0).max(262_143)).min(3).max(512),
  token_type_ids: z.array(z.number().int().min(0).max(1)).min(3).max(512),
  usage: z
    .object({
      prompt_tokens: z.number().int().min(3).max(512),
      total_tokens: z.number().int().min(3).max(512),
    })
    .strict(),
  execution,
};
export const orvletBertPredictionWireSchema = z.discriminatedUnion("task", [
  z.object({ ...wire, ...classifier }).strict(),
  z.object({ ...wire, ...discriminator }).strict(),
  z
    .object({ ...wire, task: z.literal("fill-mask"), predictions: z.array(mask).min(1).max(8) })
    .strict(),
  z
    .object({
      ...wire,
      task: z.literal("next-sentence"),
      predictions: z.array(relationship).length(2),
    })
    .strict(),
]);
const result = { requestId: z.string().uuid(), elapsedMs: z.number().finite().nonnegative() };
export const orvletTextPredictionResultSchema = z.discriminatedUnion("task", [
  z.object({ ...wire, ...result, ...classifier }).strict(),
  z.object({ ...wire, ...result, ...discriminator }).strict(),
  z
    .object({
      ...wire,
      ...result,
      task: z.literal("fill-mask"),
      predictions: z.array(mask).min(1).max(8),
    })
    .strict(),
  z
    .object({
      ...wire,
      ...result,
      task: z.literal("next-sentence"),
      predictions: z.array(relationship).length(2),
    })
    .strict(),
]);
export type OrvletTextPredictionRequest = z.infer<typeof orvletTextPredictionRequestSchema>;
export type OrvletTextPredictionResult = z.infer<typeof orvletTextPredictionResultSchema>;
export type OrvletBertPredictionWire = z.infer<typeof orvletBertPredictionWireSchema>;

/** Checked at the Host boundary after parsing; covers task-specific order and token accounting. */
export function validateBertPrediction(
  value: OrvletBertPredictionWire,
  expected: OrvletTextPredictionRequest,
): boolean {
  if (
    value.model !== expected.model ||
    value.task !== expected.task ||
    value.input_ids.length !== value.token_type_ids.length ||
    value.input_ids.length !== value.usage.prompt_tokens ||
    value.usage.prompt_tokens !== value.usage.total_tokens
  )
    return false;
  if (value.task === "fill-mask" && expected.task === "fill-mask") {
    if (!value.token_type_ids.every((id) => id === 0)) return false;
    const positions = value.predictions.map((item) => item.position);
    return (
      new Set(positions).size === positions.length &&
      value.predictions.every(
        (mask, index, all) =>
          mask.position < value.input_ids.length - 1 &&
          (index === 0 || mask.position > all[index - 1]!.position) &&
          mask.candidates.length === expected.topK &&
          new Set(mask.candidates.map((item) => item.token_id)).size === expected.topK &&
          mask.candidates.every((item, rank, candidates) => {
            const previous = candidates[rank - 1];
            return (
              !previous ||
              item.probability < previous.probability ||
              (item.probability === previous.probability && item.token_id > previous.token_id)
            );
          }),
      )
    );
  }
  if (value.task === "detect-replaced") {
    return (
      value.token_type_ids.every((id) => id === 0) &&
      value.predictions.length === value.input_ids.length &&
      value.predictions[0]!.special &&
      value.predictions.at(-1)!.special &&
      value.predictions.every(
        (item, position) =>
          item.position === position && item.token_id === value.input_ids[position],
      )
    );
  }
  if (value.task === "classify") {
    const indices = value.predictions.map((item) => item.index);
    const paired = expected.task === "classify" && expected.textPair !== undefined;
    const validSegments = paired
      ? value.token_type_ids[0] === 0 &&
        value.token_type_ids.at(-1) === 1 &&
        value.token_type_ids.every((id, index, all) => index === 0 || id >= all[index - 1]!)
      : value.token_type_ids.every((id) => id === 0);
    return (
      validSegments &&
      new Set(indices).size === indices.length &&
      indices.every((index) => index < indices.length) &&
      new Set(value.predictions.map((item) => item.label)).size === indices.length &&
      (value.classification_mode === "multi-label" ||
        Math.abs(value.predictions.reduce((sum, item) => sum + item.probability, 0) - 1) <
          0.0001) &&
      value.predictions.every((item, rank, all) => {
        const prior = all[rank - 1];
        return (
          !prior ||
          item.probability < prior.probability ||
          (item.probability === prior.probability && item.index > prior.index)
        );
      })
    );
  }
  if (value.task === "next-sentence") {
    if (
      value.token_type_ids[0] !== 0 ||
      value.token_type_ids.at(-1) !== 1 ||
      value.token_type_ids.some((id, index, all) => index > 0 && id < all[index - 1]!)
    )
      return false;
    return (
      new Set(value.predictions.map((item) => item.index)).size === 2 &&
      Math.abs(value.predictions.reduce((sum, item) => sum + item.probability, 0) - 1) < 0.0001 &&
      value.predictions.every((item, rank, all) => {
        const previous = all[rank - 1];
        return (
          item.label === (item.index === 0 ? "IsNext" : "NotNext") &&
          (!previous ||
            item.probability < previous.probability ||
            (item.probability === previous.probability && item.index > previous.index))
        );
      })
    );
  }
  return false;
}
