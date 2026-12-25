// Anthropic Messages on Amazon Bedrock (InvokeModel) and on Google Vertex AI (rawPredict)
// (specs/cloud-provider-credentials.md, "Endpoint formats").
//
// The Anthropic SDK builds a Messages request for `{baseURL}/messages`; this layer sends the same
// body to the cloud's model endpoint and turns Bedrock's event stream back into the server-sent
// events the Anthropic API sends, so the SDK reads the response unchanged.

import { ModelErrorCode } from "@orvlet/contracts";
import { AwsEventStreamDecoder, type AwsEventStreamMessage } from "./aws-eventstream.js";
import {
  ANTHROPIC_DIRECT_ONLY_HEADERS,
  anthropicErrorType,
  awsErrorMessage,
  isRecord,
  normalizeAwsErrorResponse,
  normalizeGoogleErrorResponse,
  readProviderRequest,
  stripTrailingSlash,
  type ProviderFetch,
} from "./cloud-fetch-utils.js";
import { AiSdkModelAdapterError } from "./errors.js";

export type AnthropicCloudEndpoint = "bedrock" | "vertex";

export const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";
export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";

function invalid(message: string): never {
  throw new AiSdkModelAdapterError(ModelErrorCode.InvalidModelRequest, message);
}

function sseEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Streams Anthropic server-sent events for an InvokeModelWithResponseStream event stream. */
export function bedrockInvokeStreamToAnthropicEvents(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const textDecoder = new TextDecoder();
  const decoder = new AwsEventStreamDecoder();
  const reader = body.getReader();
  let finished = false;
  const translate = (message: AwsEventStreamMessage): string => {
    const payloadText = textDecoder.decode(message.payload);
    let payload: unknown;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      payload = undefined;
    }
    const messageType = message.headers[":message-type"];
    if (messageType === "exception" || messageType === "error") {
      finished = true;
      const name = String(message.headers[":exception-type"] ?? message.headers[":error-code"] ?? "");
      return sseEvent("error", {
        type: "error",
        error: {
          type: anthropicErrorType(name, 0),
          message: awsErrorMessage(payload, "The provider ended the stream with an error."),
        },
      });
    }
    if (message.headers[":event-type"] !== "chunk" || !isRecord(payload) || typeof payload.bytes !== "string") {
      return "";
    }
    const eventText = Buffer.from(payload.bytes, "base64").toString("utf8");
    let event: unknown;
    try {
      event = JSON.parse(eventText);
    } catch {
      return "";
    }
    if (!isRecord(event) || typeof event.type !== "string") return "";
    return sseEvent(event.type, event);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // A pull that enqueues nothing is not called again, so read until there is output: a
        // network chunk often holds only part of a message or events that translate to nothing.
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            if (decoder.hasPartialMessage()) {
              controller.enqueue(
                encoder.encode(
                  sseEvent("error", {
                    type: "error",
                    error: { type: "api_error", message: "The provider's event stream ended in the middle of a message." },
                  }),
                ),
              );
            }
            controller.close();
            return;
          }
          const out = decoder.push(value).map(translate).join("");
          if (out) controller.enqueue(encoder.encode(out));
          if (finished) {
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          if (out) return;
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

function modelPath(endpoint: AnthropicCloudEndpoint, model: string, stream: boolean): string {
  if (endpoint === "bedrock") {
    // Model ids contain `:` and inference profile ARNs contain `/`; both are one path segment.
    return `/model/${encodeURIComponent(model)}/${stream ? "invoke-with-response-stream" : "invoke"}`;
  }
  return `/publishers/anthropic/models/${encodeURIComponent(model).replace(/%40/gu, "@")}:${stream ? "streamRawPredict" : "rawPredict"}`;
}

/** Rewrites Anthropic Messages requests for Bedrock InvokeModel or Vertex AI rawPredict. */
export function createAnthropicCloudFetch(
  fetch: ProviderFetch,
  options: { readonly endpoint: AnthropicCloudEndpoint; readonly baseURL: string },
): ProviderFetch {
  const base = stripTrailingSlash(options.baseURL);
  return async (input, init) => {
    const request = await readProviderRequest(input, init);
    if (request.method !== "POST" || !/\/messages\/?$/u.test(new URL(request.url).pathname)) {
      invalid(
        options.endpoint === "bedrock"
          ? "Anthropic Messages on Bedrock supports only model requests."
          : "Anthropic Messages on Vertex AI supports only model requests.",
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(request.body ?? "");
    } catch {
      invalid("The model request body is not JSON.");
    }
    if (!isRecord(body) || typeof body.model !== "string") invalid("The request names no model.");
    const { model, stream: streamField, ...rest } = body;
    const stream = streamField === true;
    const headers = new Headers(request.headers);
    for (const name of ANTHROPIC_DIRECT_ONLY_HEADERS) headers.delete(name);
    const payload: Record<string, unknown> = {
      ...rest,
      anthropic_version: options.endpoint === "bedrock" ? BEDROCK_ANTHROPIC_VERSION : VERTEX_ANTHROPIC_VERSION,
    };
    if (options.endpoint === "bedrock") {
      const betas = headers.get("anthropic-beta");
      headers.delete("anthropic-beta");
      if (betas) {
        const list = betas.split(",").map((beta) => beta.trim()).filter(Boolean);
        if (list.length > 0) payload.anthropic_beta = list;
      }
      headers.set("accept", stream ? "application/vnd.amazon.eventstream" : "application/json");
    }
    headers.set("content-type", "application/json");
    const response = await fetch(`${base}${modelPath(options.endpoint, model as string, stream)}`, {
      ...request.init,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (options.endpoint === "vertex") {
      return response.ok ? response : normalizeGoogleErrorResponse(response);
    }
    if (!response.ok) return normalizeAwsErrorResponse(response, "anthropic");
    if (!stream) return response;
    if (!response.body) invalid("The provider returned an empty stream.");
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("content-type", "text/event-stream");
    responseHeaders.delete("content-length");
    return new Response(bedrockInvokeStreamToAnthropicEvents(response.body), { status: 200, headers: responseHeaders });
  };
}
