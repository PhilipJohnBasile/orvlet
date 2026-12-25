/**
 * Prompt Enhance through the Orvlet Engine (specs/prompt-enhance-row2646.md): one non-streaming chat
 * completion with a local chat model rewrites a short image, video or 3D idea into a detailed
 * prompt. The answer is untrusted text; `parsePromptEnhanceAnswer` reads it. No retries, no cloud.
 */
import { z } from "zod";
import {
  PROMPT_ENHANCE_MAX_INPUT_CHARS,
  buildPromptEnhanceMessages,
  parsePromptEnhanceAnswer,
  type PromptEnhanceKind,
  type PromptEnhanceOutcome,
} from "@orvlet/shared/prompt-enhance";

type EnhanceCall = (
  path: string,
  init: { method?: string; body?: string | FormData; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

/** Loading a model and writing ~200 tokens; far shorter than a transcription. */
const ENHANCE_TIMEOUT_MS = 3 * 60_000;
const MAX_NEW_TOKENS = 700;

export interface OrvletEnginePromptEnhanceRequest {
  kind: PromptEnhanceKind;
  model: string;
  prompt: string;
  layout?: boolean;
  signal?: AbortSignal;
}

export interface OrvletEnginePromptEnhanceCalls {
  /** Local chat models the engine lists (capability `chat`). Starts the engine. */
  promptEnhanceModels(options?: { signal?: AbortSignal }): Promise<string[]>;
  /** Rewrites a short idea into a detailed prompt with the named local chat model. */
  enhancePrompt(request: OrvletEnginePromptEnhanceRequest): Promise<PromptEnhanceOutcome>;
}

const modelsSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(2048), capabilities: z.array(z.string().max(64)).max(16).optional() }).passthrough()),
});
const completionSchema = z
  .object({
    model: z.string().max(2048).optional(),
    choices: z
      .array(z.object({ message: z.object({ content: z.string().max(200_000).nullable().optional() }).passthrough() }).passthrough())
      .min(1),
  })
  .passthrough();

export function createPromptEnhanceCalls(call: EnhanceCall, fail: (message: string) => Error): OrvletEnginePromptEnhanceCalls {
  return {
    async promptEnhanceModels(options) {
      const response = await call("/models", options?.signal ? { signal: options.signal } : {});
      const parsed = modelsSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw fail("The Orvlet Engine returned a model list Orvlet cannot read.");
      return parsed.data.data.filter((model) => model.capabilities?.includes("chat")).map((model) => model.id);
    },
    async enhancePrompt(request) {
      const model = request.model.trim();
      const prompt = request.prompt.trim();
      if (!model || model.length > 256) throw fail("Choose a local chat model to enhance the prompt.");
      if (!prompt || [...prompt].length > PROMPT_ENHANCE_MAX_INPUT_CHARS) {
        throw fail(`A prompt to enhance takes 1–${PROMPT_ENHANCE_MAX_INPUT_CHARS} characters.`);
      }
      if (request.layout && request.kind !== "image") throw fail("A scene layout is only available for image prompts.");
      const started = Date.now();
      const response = await call("/chat/completions", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({
          model,
          messages: buildPromptEnhanceMessages(request.kind, prompt, request.layout === true),
          temperature: 0.7,
          max_tokens: MAX_NEW_TOKENS,
          enable_thinking: false,
          stream: false,
        }),
        timeoutMs: ENHANCE_TIMEOUT_MS,
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const answer = completionSchema.safeParse(await response.json().catch(() => undefined));
      if (!answer.success) throw fail("The Orvlet Engine returned an answer Orvlet cannot read.");
      const parsed = parsePromptEnhanceAnswer(answer.data.choices[0]?.message.content ?? "", request.layout === true);
      if (!parsed.ok) throw fail(parsed.message);
      return {
        kind: request.kind,
        model: answer.data.model ?? model,
        original: prompt,
        enhanced: parsed.enhanced,
        ...(parsed.layout ? { layout: parsed.layout } : {}),
        ...(parsed.layoutIssue ? { layoutIssue: parsed.layoutIssue } : {}),
        seconds: Math.round((Date.now() - started) / 100) / 10,
      };
    },
  };
}
