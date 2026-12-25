/**
 * File mention cost and summary through the Orvlet Engine (specs/file-mention-modes.md, row 2781).
 * One tokenizer call per mention text and one non-streaming chat completion per summary, both on the
 * engine's loopback API with the loaded local model. Answers are untrusted text; the shared parsers
 * bound them. No retries, no cloud.
 */
import { z } from "zod";
import {
  buildFileSummaryMessages,
  parseFileSummaryAnswer,
  type FileMentionLocalResult,
  FILE_MENTION_SUMMARY_MAX_TOKENS,
} from "@orvlet/shared/file-mention-local";

type FileMentionCall = (
  path: string,
  init: { method?: string; body?: string; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

/** Loading a model and writing at most a short paragraph; generous for a cold start. */
const TOKENIZE_TIMEOUT_MS = 30_000;
const SUMMARY_TIMEOUT_MS = 3 * 60_000;

export interface OrvletEngineFileMentionRequest {
  action: "tokenize" | "summarize";
  model?: string;
  text: string;
  path?: string;
  signal?: AbortSignal;
}

export interface OrvletEngineFileMentionCalls {
  /** Counts text with a loaded model's own tokenizer (row 2781). */
  fileMentionLocal(request: OrvletEngineFileMentionRequest): Promise<FileMentionLocalResult>;
}

const tokenizeSchema = z
  .object({ tokens: z.array(z.union([z.number(), z.array(z.unknown())])).max(1_000_000), model: z.string().max(2_048).optional() })
  .passthrough();
const completionSchema = z
  .object({
    model: z.string().max(2_048).optional(),
    choices: z
      .array(z.object({ message: z.object({ content: z.string().max(200_000).nullable().optional() }).passthrough() }).passthrough())
      .min(1),
  })
  .passthrough();

export function createFileMentionCalls(call: FileMentionCall, fail: (message: string) => Error): OrvletEngineFileMentionCalls {
  async function count(model: string | undefined, text: string, signal?: AbortSignal): Promise<{ tokens: number; model: string }> {
    const answer = await call("/tokenize", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ ...(model ? { model } : {}), content: text, add_special: false, parse_special: false }),
      timeoutMs: TOKENIZE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    const parsed = tokenizeSchema.safeParse(await answer.json().catch(() => undefined));
    if (!parsed.success) throw fail("The Orvlet Engine returned a token count Orvlet cannot read.");
    return { tokens: parsed.data.tokens.length, model: parsed.data.model ?? model ?? "" };
  }
  return {
    async fileMentionLocal(request) {
      if (!request.text) throw fail("The mention has no text to count.");
      if (request.action === "tokenize") {
        const counted = await count(request.model, request.text, request.signal);
        return { ok: true, action: "tokenize", tokens: counted.tokens, model: counted.model };
      }
      const path = request.path?.trim();
      if (!path) throw fail("A summary needs the file's path.");
      const answer = await call("/chat/completions", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({
          ...(request.model ? { model: request.model } : {}),
          messages: buildFileSummaryMessages(path, request.text),
          temperature: 0,
          max_tokens: FILE_MENTION_SUMMARY_MAX_TOKENS,
          enable_thinking: false,
          stream: false,
        }),
        timeoutMs: SUMMARY_TIMEOUT_MS,
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const parsed = completionSchema.safeParse(await answer.json().catch(() => undefined));
      if (!parsed.success) throw fail("The Orvlet Engine returned a summary Orvlet cannot read.");
      const summary = parseFileSummaryAnswer(parsed.data.choices[0]?.message.content ?? "");
      if (!summary) throw fail("The local model returned an empty summary.");
      // Count the summary that will be sent, with the same tokenizer.
      const counted = await count(request.model, summary, request.signal);
      return { ok: true, action: "summarize", summary, tokens: counted.tokens, model: parsed.data.model ?? counted.model };
    },
  };
}
