import { promptEnhanceRequestSchema, type PromptEnhanceResult } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "@orvlet/services/node";

/**
 * Prompt Enhance IPC (specs/prompt-enhance-row2646.md): lists local chat models and rewrites one
 * idea at a time per window through the engine. The engine's token never reaches the renderer.
 */
export function createEnginePromptEnhanceHandler(media: Pick<OrvletEngineMediaService, "promptEnhanceModels" | "enhancePrompt">) {
  const RUNNING = new Set<number>();
  return async (senderId: number, payload: unknown, signal?: AbortSignal): Promise<PromptEnhanceResult> => {
    const parsed = promptEnhanceRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "Prompt Enhance sent an invalid request." };
    const request = parsed.data;
    try {
      if (request.action === "models") {
        return { ok: true, action: "models", models: await media.promptEnhanceModels(signal ? { signal } : undefined) };
      }
      if (RUNNING.has(senderId)) return { ok: false, message: "A prompt is already being enhanced in this window." };
      RUNNING.add(senderId);
      try {
        const outcome = await media.enhancePrompt({
          kind: request.kind,
          model: request.model,
          prompt: request.prompt,
          ...(request.layout ? { layout: true } : {}),
          ...(signal ? { signal } : {}),
        });
        return { ok: true, action: "enhance", ...outcome };
      } finally {
        RUNNING.delete(senderId);
      }
    } catch (error) {
      return { ok: false, message: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) };
    }
  };
}
