// Original-text edit proposals use only this Host's authenticated Engine endpoint.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { EditorSpeculationObservation } from "@orvlet/shared";

const count = z.number().int().nonnegative().max(1_000_000);
const responseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
  usage: z.object({ completion_tokens_details: z.object({
    accepted_prediction_tokens: count,
    rejected_prediction_tokens: count,
  }).optional(), speculative_decoding: z.object({
    method: z.literal("draft-model"), draft_model_id: z.string().min(1).max(512),
    accepted_tokens: count, rejected_tokens: count,
  }).optional() }).optional(),
}).refine((body) => !(body.usage?.completion_tokens_details && body.usage.speculative_decoding),
  "Only the active proposal mechanism reports verification counters.");

export async function requestEngineEditPrediction(input: {
  modelId: string; prompt: string; prediction: string; maxTokens: number;
  owner: { workspacePath: string; workspaceIdentity?: string; path: string };
  target: { baseUrl: string; headers: Record<string, string> };
  fetcher: typeof globalThis.fetch; signal: AbortSignal;
}): Promise<{ text: string; speculation?: EditorSpeculationObservation }> {
  input.signal.throwIfAborted();
  const cacheKey = "editor-edit:" + createHash("sha256")
    .update(input.owner.workspaceIdentity?.trim() || input.owner.workspacePath)
    .update("\0").update(input.owner.path).digest("hex");
  const response = await input.fetcher(`${input.target.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", ...input.target.headers },
    body: JSON.stringify({ model: input.modelId, messages: [{ role: "user", content: input.prompt }],
      prediction: { type: "content", content: input.prediction }, max_tokens: input.maxTokens,
      prompt_cache_key: cacheKey,
      temperature: 0, stream: false }), signal: input.signal, redirect: "error",
  });
  input.signal.throwIfAborted();
  if (!response.ok) throw Error(`The Orvlet Engine answered ${response.status}.`);
  const body = responseSchema.safeParse(await response.json());
  input.signal.throwIfAborted();
  if (!body.success) throw Error("The Orvlet Engine returned an invalid edit prediction result.");
  const details = body.data.usage?.completion_tokens_details;
  const draft = body.data.usage?.speculative_decoding;
  const speculation: EditorSpeculationObservation | undefined = draft
    ? { mechanism: "draft-model", draftModelId: draft.draft_model_id,
      acceptedTokens: draft.accepted_tokens, rejectedTokens: draft.rejected_tokens }
    : details ? { mechanism: "original-text", acceptedTokens: details.accepted_prediction_tokens,
      rejectedTokens: details.rejected_prediction_tokens } : undefined;
  return { text: body.data.choices[0]!.message.content,
    ...(speculation ? { speculation } : {}),
  };
}
