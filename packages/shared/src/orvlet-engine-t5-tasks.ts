import { z } from "zod";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const controls = (text: string) =>
  Array.from(text).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
export const orvletT5TaskModelSchema = z
  .string()
  .startsWith("t5-task:/")
  .refine((value) => bytes(value.slice("t5-task:".length)) <= 2000 && !controls(value), {
    message: "Choose an absolute local T5 checkpoint folder.",
  });
export const orvletOriginalT5TaskSchema = z
  .string()
  .refine((value) => value.trim().length > 0 && bytes(value) <= 128 && !controls(value), {
    message: "Enter the exact original task name, at most 128 bytes without control characters.",
  });
export const orvletT5GenerationRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    model: orvletT5TaskModelSchema,
    text: z.string().refine((value) => value.trim().length > 0 && bytes(value) <= 32_768, {
      message: "Enter nonempty text of at most 32 KiB.",
    }),
    task: orvletOriginalT5TaskSchema.optional(),
  })
  .strict();
const policySchema = z
  .object({
    max_length: z.number().int().min(2).max(512),
    min_length: z.number().int().min(0).max(512),
    num_beams: z.union([z.literal(1), z.literal(4)]),
    early_stopping: z.boolean(),
    length_penalty: z.number().finite().min(0).max(4),
    no_repeat_ngram_size: z.number().int().min(0).max(16),
    decoder_start_token_id: z.literal(0),
    eos_token_id: z.literal(1),
    pad_token_id: z.literal(0),
  })
  .strict();
const wire = {
  object: z.literal("seq2seq.generation"),
  model: orvletT5TaskModelSchema,
  task: orvletOriginalT5TaskSchema.nullable(),
  text: z.string().refine((value) => bytes(value) <= 1 << 20),
  token_ids: z.array(z.number().int().min(0).max(32127)).min(2).max(512),
  finish_reason: z.enum(["eos", "length"]),
  usage: z
    .object({
      input_tokens: z.number().int().min(1).max(512),
      output_tokens: z.number().int().min(1).max(511),
    })
    .strict(),
  generation_policy: policySchema,
};

/** Mirrors the admitted original native token/count/policy semantics, not chat defaults. */
function consistent(value: z.infer<z.ZodObject<typeof wire>>): boolean {
  const ids = value.token_ids,
    policy = value.generation_policy;
  return (
    policy.min_length <= policy.max_length &&
    ids.length <= policy.max_length &&
    ids[0] === 0 &&
    ids.length - 1 === value.usage.output_tokens &&
    !ids.slice(1, -1).includes(1) &&
    (value.finish_reason === "eos"
      ? ids.at(-1) === 1 && ids.length > policy.min_length
      : ids.at(-1) !== 1 && ids.length === policy.max_length)
  );
}
export const orvletT5GenerationWireSchema = z.object(wire).strict().refine(consistent, {
  message: "The T5 output does not match its complete original token and finish policy.",
});
export const orvletT5GenerationResultSchema = z
  .object({ ...wire, requestId: z.string().uuid(), elapsedMs: z.number().finite().nonnegative() })
  .strict()
  .refine(consistent);
export type OrvletT5GenerationRequest = z.infer<typeof orvletT5GenerationRequestSchema>;
export type OrvletT5GenerationResult = z.infer<typeof orvletT5GenerationResultSchema>;
export type OrvletT5GenerationWire = z.infer<typeof orvletT5GenerationWireSchema>;

export function validateT5Generation(
  value: OrvletT5GenerationWire,
  expected: Pick<OrvletT5GenerationRequest, "model" | "task">,
): boolean {
  return (
    value.model === expected.model && value.task === (expected.task ?? null) && consistent(value)
  );
}
