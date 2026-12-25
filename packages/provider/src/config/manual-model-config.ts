import { z } from "zod";
import { completeModelConfigDataSchema, modelConfigDataSchema } from "@orvlet/shared/model-config";

const complete = completeModelConfigDataSchema.shape;
const manualPropertiesSchema = complete.properties
  .pick({
    contextWindow: true,
    supportsJsonSchemaOutput: true,
    supportsNativeWebSearch: true,
    supportsMidConversationSystem: true,
    promptProfile: true,
    toolCalling: true,
    editFormat: true,
    toolProfile: true,
    originalImageDetail: true,
    preservedThinking: true,
    anthropicRequestRules: true,
    memoryBytes: true,
    ollamaKeepAlive: true,
    ollamaNumCtx: true,
    price: true,
    fallbackModels: true,
    canaryModel: true,
    requestControls: true,
    lifecycle: true,
    remoteServing: true,
  })
  .extend({
    inputFormat: complete.properties.shape.inputFormat
      .pick({
        supportsImage: true,
        supportsVideo: true,
        supportsPdf: true,
      })
      // Audio input (specs/orvlet-engine-audio-input.md): optional, so a rule without it keeps the
      // recommended value and rules saved before it existed stay valid.
      .extend({ supportsAudio: complete.properties.shape.inputFormat.shape.supportsAudio.optional() }),
    // Tool calling as reported by model discovery (specs/provider-neutral-models.md). Optional:
    // a manual rule without it inherits the value of the recommended rules.
    supportsToolCall: complete.properties.shape.supportsToolCall.optional(),
  });
// Manual mode only freezes the product's explicitly exposed leaves; added system fields are by default not personal manual configurations.
export const manualModelConfigSchema = completeModelConfigDataSchema
  .pick({ enabled: true })
  .extend({
    enabled: modelConfigDataSchema.shape.enabled,
    properties: manualPropertiesSchema,
    optionSpecs: complete.optionSpecs.pick({ reasoningLevel: true }).extend({
      maxOutputTokens: complete.optionSpecs.shape.maxOutputTokens.pick({ max: true }),
    }),
  });

export type ManualModelConfig = z.infer<typeof manualModelConfigSchema>;

/** The draft/legacy complete removal rules are derived from the schema structure to avoid keeping a second edited field list. */
export function extractManualModelConfig(input: unknown): ManualModelConfig {
  return manualModelConfigSchema.parse(pickSchemaFields(manualModelConfigSchema, input));
}

/** Retain the independent enabled and system sheets; intelligent configuration recovery and rule synthesis both use the same field assignment. */
export function clearManualModelConfig(input: z.infer<typeof modelConfigDataSchema>) {
  return modelConfigDataSchema.parse(
    omitSchemaFields(manualModelConfigSchema.omit({ enabled: true }), input),
  );
}

/**
 * The recommended configuration a manual rule is overlaid on. Unlike `clearManualModelConfig` it
 * keeps optional reported leaves (tool calling), so a manual rule that omits them inherits them.
 */
export function clearManualModelConfigForOverlay(input: z.infer<typeof modelConfigDataSchema>) {
  return modelConfigDataSchema.parse(
    omitSchemaFields(
      manualModelConfigSchema.omit({ enabled: true }).extend({
        properties: manualPropertiesSchema.omit({ supportsToolCall: true }).extend({
          inputFormat: manualPropertiesSchema.shape.inputFormat.omit({ supportsAudio: true }),
        }),
      }),
      input,
    ),
  );
}

function omitSchemaFields(schema: z.ZodObject, input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  return Object.fromEntries(
    Object.entries(input).flatMap(([key, value]) => {
      const child = schema.shape[key];
      if (!child) return [[key, value]];
      if (!(child instanceof z.ZodObject) || value == null) return [];
      const remaining = omitSchemaFields(child, value);
      return remaining && typeof remaining === "object" && Object.keys(remaining).length
        ? [[key, remaining]]
        : [];
    }),
  );
}

function pickSchemaFields(schema: z.ZodObject, input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const source = input as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(schema.shape).flatMap(([key, child]) => {
      if (!(key in source)) return [];
      return [
        [key, child instanceof z.ZodObject ? pickSchemaFields(child, source[key]) : source[key]],
      ];
    }),
  );
}
