import { z } from "zod";

export const orvletEngineApiModelSchema = z.object({
  id: z.string().min(1).max(2048),
  capabilities: z.array(z.string().min(1).max(64)).max(32),
  loaded: z.boolean().optional(),
  format: z.string().max(32).optional(),
  alias_of: z.string().max(2048).optional(),
}).strip();

export const orvletEngineApiEpochSchema = z.string().uuid();
export const orvletEngineApiSnapshotSchema = z.discriminatedUnion("process", [
  z.object({
    process: z.literal("running"),
    epoch: orvletEngineApiEpochSchema,
    generation: z.number().int().nonnegative(),
    origin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u).refine((value) => {
      const port = Number(value.slice(value.lastIndexOf(":") + 1));
      return port >= 1 && port <= 65_535;
    }),
    version: z.string().max(64),
    protocols: z.array(z.enum(["openai", "anthropic", "ollama"])).max(3),
    health: z.boolean(),
    capabilities: z.array(z.string().max(64)).max(64),
    models: z.array(orvletEngineApiModelSchema).max(10_000),
  }).strict(),
  z.object({
    process: z.enum(["stopped", "starting", "unavailable", "failed"]),
    generation: z.number().int().nonnegative(),
    detail: z.string().max(4096).optional(),
  }).strict(),
]);

/** Only the explicit expected-epoch Reveal key / Copy key action returns this shape. */
export const orvletEngineApiKeySchema = z.object({
  epoch: orvletEngineApiEpochSchema,
  token: z.string().regex(/^[0-9a-f]{64}$/u),
}).strict();

export type OrvletEngineApiSnapshot = z.infer<typeof orvletEngineApiSnapshotSchema>;
export type OrvletEngineApiRunning = Extract<OrvletEngineApiSnapshot, { process: "running" }>;
export type OrvletEngineApiKey = z.infer<typeof orvletEngineApiKeySchema>;

export const ORVLET_ENGINE_EXAMPLE_ROUTES = {
  chat: "/v1/chat/completions",
  decisions: "/v1/decisions",
  systemone: "/v1/systemone",
  context: "/orvlet/context/admit",
} as const;

const modelId = z.string().min(1).max(2048);
const prompt = z.string().trim().min(1).max(8192);
export const orvletEngineExampleRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("chat"), model: modelId, system: prompt.optional(), prompt,
    temperature: z.number().min(0).max(2), maxTokens: z.number().int().min(1).max(8192),
  }).strict(),
  z.object({ operation: z.literal("decisions"), model: modelId, prompt }).strict(),
  z.object({ operation: z.literal("systemone"), model: modelId, prompt }).strict(),
  z.object({
    operation: z.literal("context"), model: modelId, requiredContextTokens: z.number().int().min(1).max(1_048_576),
  }).strict(),
]);
export type OrvletEngineExampleRequest = z.infer<typeof orvletEngineExampleRequestSchema>;

export const orvletEngineExampleResultSchema = z.object({
  totalMs: z.number().nonnegative(),
  responseText: z.string().max(32_768),
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
}).strict();
export type OrvletEngineExampleResult = z.infer<typeof orvletEngineExampleResultSchema>;

export function orvletEngineExampleBody(request: OrvletEngineExampleRequest): object {
  switch (request.operation) {
    case "chat":
      return {
        model: request.model,
        messages: [
          ...(request.system ? [{ role: "system", content: request.system }] : []),
          { role: "user", content: request.prompt },
        ],
        temperature: request.temperature, max_tokens: request.maxTokens, stream: false,
      };
    case "decisions":
      return { model: request.model, question: request.prompt, options: { type: "boolean" } };
    case "systemone":
      return {
        model: request.model, state: request.prompt,
        questions: { clear: { type: "noul", instructions: "Is this a clear request?" } },
      };
    case "context":
      return { model: request.model, requiredContextTokens: request.requiredContextTokens };
  }
}
