// Request helpers of the model comparison service (specs/model-comparisons.md): the user-facing
// refusal, runtime validation of renderer requests and `provider/model` parsing.
import type { ComparisonAnswer, ComparisonMessage } from "@orvlet/shared/model-comparisons";

export interface ModelComparisonTextGenerator {
  generateText(params: {
    workspacePath: string;
    parentTaskId?: string;
    workspaceIdentity?: string;
    selection: { providerId: string; modelId: string; options?: { reasoningLevel: string } };
    messages: ComparisonMessage[];
    querySource: string;
    maxOutputTokens: number;
    requestTimeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ text: string; usage?: { inputTokens?: number; outputTokens?: number } }>;
}

/** A refusal whose message is shown to the user. */
export class ComparisonError extends Error {}

interface SafeParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } };
}

/** The request, validated at runtime (the renderer is not trusted to send the declared types). */
export function parseParams<T>(schema: SafeParser<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ComparisonError(parsed.error.issues[0]?.message ?? "The request is not valid.");
  return parsed.data;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseComparisonModel(model: string): { providerId: string; modelId: string } {
  const slash = model.indexOf("/");
  return { providerId: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** A reported token count as stored: a non-negative whole number, or undefined when invalid. */
export function tokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

/**
 * The duration and reported token counts of a finished request, as saved. Counts a provider
 * reports wrongly (negative, not finite, too large) are dropped.
 */
export function reportedUsage(
  result: { usage?: { inputTokens?: unknown; outputTokens?: unknown } },
  durationMs: number,
): { durationMs: number; inputTokens?: number; outputTokens?: number } {
  const inputTokens = tokenCount(result.usage?.inputTokens);
  const outputTokens = tokenCount(result.usage?.outputTokens);
  return {
    durationMs,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

/** A finished answer as saved; the answer text is kept whatever the reported counts were. */
export function doneAnswer(
  result: { text: unknown; usage?: { inputTokens?: unknown; outputTokens?: unknown } },
  durationMs: number,
): Partial<ComparisonAnswer> {
  return {
    status: "done",
    text: typeof result.text === "string" ? result.text : "",
    ...reportedUsage(result, durationMs),
  };
}
