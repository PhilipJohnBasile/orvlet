import { z } from "zod";
import { isOrvletEngineBaseUrl, type OrvletEngineEndpoint } from "@orvlet/shared/orvlet-engine";
import {
  SYNTHETIC_RECIPE_MAX_OUTPUT_TOKENS,
  SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS,
} from "@orvlet/shared/train-and-export";
import type { SyntheticTrainingTextGenerator } from "./syntheticRecipeStoreV153Row1421.js";

const generationRequestSchema = z
  .object({
    modelId: z.string().min(1).max(2_048),
    systemPrompt: z.string().min(1).max(4_096),
    prompt: z.string().min(1).max(8_192),
    maxOutputTokens: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_OUTPUT_TOKENS),
    temperature: z.number().finite().min(0).max(2),
  })
  .strict();
const modelListSchema = z.object({ data: z.array(z.object({ id: z.string().min(1).max(2_048) }).passthrough()).max(10_000) }).passthrough();
const completionSchema = z
  .object({
    model: z.string().min(1).max(2_048),
    choices: z
      .array(
        z.object({ message: z.object({ content: z.string().max(SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS) }).passthrough() }).passthrough(),
      )
      .length(1),
  })
  .passthrough();
const RESPONSE_TIMEOUT_MS = 20 * 60_000;
const RESPONSE_BYTE_LIMIT = 1024 * 1024;

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The Engine returned an empty generation response.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > RESPONSE_BYTE_LIMIT) throw new Error("The Engine generation response exceeded its size limit.");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new Error("The Engine returned a generation response Orvlet cannot read.");
  }
}

/** Direct, request-scoped generation through this Main's authenticated loopback Engine only. */
export function createSelectedModelTextGeneratorV153Row1421(options: {
  readonly endpoint: () => Promise<OrvletEngineEndpoint>;
  readonly fetch?: typeof fetch;
}): SyntheticTrainingTextGenerator {
  const fetchImpl = options.fetch ?? fetch;
  return {
    async generate(input) {
      const request = generationRequestSchema.parse({
        modelId: input.modelId,
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens,
        temperature: input.temperature,
      });
      if (input.signal.aborted) throw input.signal.reason ?? new Error("Generation was cancelled.");
      const endpoint = await options.endpoint();
      if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new Error("Synthetic generation requires this window's local Orvlet Engine.");
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)]);
      const headers = { Authorization: `Bearer ${endpoint.token}` };
      const modelResponse = await fetchImpl(`${endpoint.baseUrl}/models`, {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      });
      if (!modelResponse.ok) {
        await modelResponse.body?.cancel();
        throw new Error("The selected local model could not be checked in the Orvlet Engine.");
      }
      const listed = modelListSchema.safeParse(await readJson(modelResponse));
      if (!listed.success || !listed.data.data.some((model) => model.id === request.modelId)) {
        throw new Error("The selected model is not present in the Orvlet Engine. Choose an installed local chat model.");
      }
      if (signal.aborted) throw signal.reason ?? new Error("Generation was cancelled.");
      const completionResponse = await fetchImpl(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: request.modelId,
          messages: [
            { role: "system", content: request.systemPrompt },
            { role: "user", content: request.prompt },
          ],
          max_tokens: request.maxOutputTokens,
          temperature: request.temperature,
          stream: false,
        }),
        redirect: "error",
        signal,
      });
      if (!completionResponse.ok) {
        await completionResponse.body?.cancel();
        throw new Error(`The Engine refused generation for the selected model (${completionResponse.status}).`);
      }
      const completion = completionSchema.safeParse(await readJson(completionResponse));
      if (!completion.success) throw new Error("The Engine returned an invalid generation response.");
      if (completion.data.model !== request.modelId) throw new Error("The Engine answered with a different model than the one selected.");
      const text = completion.data.choices[0]?.message.content;
      if (!text?.trim()) throw new Error("The selected model returned an empty answer.");
      if (input.signal.aborted) throw input.signal.reason ?? new Error("Generation was cancelled.");
      return { modelId: completion.data.model, text };
    },
  };
}
