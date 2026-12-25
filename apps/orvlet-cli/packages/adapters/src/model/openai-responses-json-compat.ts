import { randomUUID } from "node:crypto";
import { rawReasoningItemId } from "./openai-responses-reasoning-text.js";

type ProviderFetch = typeof globalThis.fetch;

export function createOpenAIResponsesJsonCompatFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!response.ok || isEventStream(response)) {
      return response;
    }

    const body = await parseJsonObject(response);
    if (!body) {
      return response;
    }

    const normalized = normalizeOpenAIResponsesJson(body);
    if (!normalized) {
      return response;
    }

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");

    return new Response(JSON.stringify(normalized), {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

function normalizeOpenAIResponsesJson(value: unknown): Record<string, unknown> | undefined {
  const response = asRecord(value);
  if (!response || !Array.isArray(response.output)) {
    return undefined;
  }

  const responseId =
    typeof response.id === "string" && response.id.length > 0 ? response.id : undefined;
  let changed = false;
  const output = response.output.map((item) => {
    const message = asRecord(item);
    if (message?.type === "reasoning") {
      const reasoning = reasoningTextAsSummary(message);
      if (reasoning) changed = true;
      return reasoning ?? item;
    }
    if (message?.type !== "message") {
      return item;
    }

    let normalizedMessage = message;
    if (message.id === undefined && responseId) {
      // Some Responses-compatible services in non-streaming mode react to a missing
      // message.id by having AI SDK reject the whole HTTP 200 response before reading the original body.
      normalizedMessage = {
        ...normalizedMessage,
        id: `msg_${randomUUID()}`,
      };
      changed = true;
    }

    if (!Array.isArray(message.content)) {
      return normalizedMessage;
    }

    let contentChanged = false;
    const content = message.content.map((itemContent) => {
      const outputText = asRecord(itemContent);
      if (outputText?.type !== "output_text" || outputText.annotations !== undefined) {
        return itemContent;
      }

      contentChanged = true;
      return { ...outputText, annotations: [] };
    });

    if (!contentChanged) {
      return normalizedMessage;
    }

    changed = true;
    return { ...normalizedMessage, content };
  });

  return changed ? { ...response, output } : undefined;
}

/**
 * LM Studio and other servers that expose raw reasoning return a `reasoning` item whose text is in
 * `content` (`reasoning_text` parts) and whose `summary` is empty. The AI SDK reads only `summary`,
 * so the reasoning would be dropped; copy the raw text into summary parts. Items that already have a
 * summary (OpenAI) are left unchanged. The item gets the raw-reasoning id (`orvlet_raw_<id>`). Streaming has the same repair in
 * `openai-responses-reasoning-text.ts`.
 */
function reasoningTextAsSummary(item: Record<string, unknown>): Record<string, unknown> | undefined {
  if (Array.isArray(item.summary) && item.summary.length > 0) return undefined;
  if (!Array.isArray(item.content)) return undefined;
  const summary = item.content.flatMap((part) => {
    const record = asRecord(part);
    return record?.type === "reasoning_text" && typeof record.text === "string" && record.text.length > 0
      ? [{ type: "summary_text", text: record.text }]
      : [];
  });
  if (summary.length === 0) return undefined;
  // The raw id marks full reasoning, so the transcript never labels it "Reasoning summary".
  return { ...item, summary, ...(typeof item.id === "string" ? { id: rawReasoningItemId(item.id) } : {}) };
}

function isEventStream(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true;
}

async function parseJsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(JSON.parse(await response.clone().text()));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
