import { z } from "zod";
import {
  isOrvletEngineBaseUrl,
  orvletEngineEndpointSchema,
  type OrvletEngineEndpoint,
} from "@orvlet/shared/orvlet-engine";
import {
  orvletRelevanceRequestIdSchema,
  orvletRelevanceRequestSchema,
  orvletRelevanceResultSchema,
  orvletRelevanceScoringSchema,
  type OrvletRelevanceRequest,
  type OrvletRelevanceResult,
} from "@orvlet/shared/orvlet-engine-relevance";
import type { OrvletEnginePort } from "./orvletEnginePort.js";
import {
  createOrvletEngineTextTaskOperations,
  type OrvletEngineTextTaskOperations,
} from "./orvletEngineTextTasks.js";

import {
  orvletImageClassificationRequestSchema,
  orvletImageClassificationWireSchema,
  orvletImageClassificationResultSchema,
  validateImageClassification,
  type OrvletImageClassificationRequest,
  type OrvletImageClassificationResult,
} from "@orvlet/shared/orvlet-engine-clip-classification";

export interface OrvletEngineRelevanceOperations extends OrvletEngineTextTaskOperations {
  classifyOrvletEngineImage(
    request: OrvletImageClassificationRequest,
  ): Promise<OrvletImageClassificationResult>;
  cancelOrvletEngineImageClassification(requestId: string): Promise<boolean>;
  rankOrvletEngineDocuments(request: OrvletRelevanceRequest): Promise<OrvletRelevanceResult>;
  /** Acknowledges this Host's abort; native GPU cleanup remains cooperative. */
  cancelOrvletEngineDocumentRanking(requestId: string): Promise<boolean>;
}

const wireSchema = z
  .object({
    object: z.literal("list"),
    model: z.string().max(2048),
    scoring: orvletRelevanceScoringSchema,
    results: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(63),
            relevance_score: z.number().finite(),
            document: z.object({ text: z.string().max(65_536) }).strict(),
          })
          .strict(),
      )
      .min(1)
      .max(64),
    usage: z
      .object({
        prompt_tokens: z.number().int().min(1).max(32_768),
        total_tokens: z.number().int().min(1).max(32_768),
      })
      .strict(),
  })
  .strict();
const cancellationSchema = z
  .object({
    ok: z.boolean(),
    cancelled: z.boolean(),
    active_requests: z.number().int().nonnegative(),
    request_id: z.string().max(105),
  })
  .strict();
const errorSchema = z
  .object({ error: z.object({ message: z.string().max(8192) }).passthrough() })
  .passthrough();
const UNAVAILABLE = "The Orvlet Engine runs only in the Orvlet desktop app on this Mac.";
const INVALID_RESULT = "The Orvlet Engine returned rankings that do not match this request.";

interface Correlation {
  readonly kind: "ranking" | "prediction" | "classification" | "generation";
  readonly nativeId: string;
  readonly abort: AbortController;
  endpoint?: OrvletEngineEndpoint;
  sent: boolean;
  cancelled: boolean;
  cancellation?: Promise<boolean>;
}

/** Host correlation only; native admission, model lifetime and memory remain with the engine. */
export function createOrvletEngineRelevanceOperations(
  engine?: Pick<OrvletEnginePort, "endpoint" | "state">,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): OrvletEngineRelevanceOperations {
  const fetchImpl = options.fetch ?? fetch;
  const active = new Map<string, Correlation>();

  async function read(response: Response): Promise<unknown> {
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined);
      const error = errorSchema.safeParse(payload);
      throw new Error(
        error.success ? error.data.error.message : `The Orvlet Engine answered ${response.status}.`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new Error("The Orvlet Engine returned a response Orvlet cannot read.");
    }
  }

  function stop(entry: Correlation): Promise<boolean> {
    if (entry.cancellation) return entry.cancellation;
    entry.cancelled = true;
    entry.abort.abort();
    const endpoint = entry.endpoint;
    entry.cancellation = (async () => {
      if (!endpoint || !entry.sent) return true;
      const response = await fetchImpl(`${endpoint.baseUrl}/mtplx/cancel/${entry.nativeId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${endpoint.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const value = cancellationSchema.safeParse(await read(response));
      if (
        !value.success ||
        value.data.ok !== value.data.cancelled ||
        ![entry.nativeId, `chatcmpl-${entry.nativeId}`].includes(value.data.request_id)
      ) {
        throw new Error("The engine did not return a valid cancellation acknowledgement.");
      }
      return value.data.cancelled;
    })();
    return entry.cancellation;
  }

  async function correlated<T>(
    requestId: string,
    kind: Correlation["kind"],
    route: string,
    body: unknown,
    validate: (value: unknown) => T,
  ): Promise<{ value: T; elapsedMs: number }> {
    if (!engine) throw new Error(UNAVAILABLE);
    if (active.has(requestId))
      throw new Error(`This ${kind} request is already running. Use a fresh request ID.`);
    if (active.size >= 16)
      throw new Error(
        "This window already has 16 outstanding encoder requests. Stop one before trying again.",
      );
    const entry: Correlation = {
      kind,
      // Web Crypto keeps this module safe for the browser services entry.
      nativeId: globalThis.crypto.randomUUID(),
      abort: new AbortController(),
      sent: false,
      cancelled: false,
    };
    active.set(requestId, entry);
    const started = performance.now();
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000);
    const signal = AbortSignal.any([entry.abort.signal, timeout]);
    const timedOut = () => {
      void stop(entry).catch(() => {
        /* The request reports its timeout; no retry. */
      });
    };
    timeout.addEventListener("abort", timedOut, { once: true });
    try {
      const endpoint = orvletEngineEndpointSchema.safeParse(await engine.endpoint());
      if (!endpoint.success || !isOrvletEngineBaseUrl(endpoint.data.baseUrl))
        throw new Error("The Orvlet Engine endpoint is not a valid owner-loopback address.");
      entry.endpoint = endpoint.data;
      signal.throwIfAborted();
      entry.sent = true;
      const response = await fetchImpl(`${endpoint.data.baseUrl}${route}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${endpoint.data.token}`,
          "Content-Type": "application/json",
          "x-mtplx-request-id": entry.nativeId,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      const value = validate(await read(response));
      signal.throwIfAborted();
      const state = await engine.state();
      signal.throwIfAborted();
      if (state.process !== "running" || state.generation !== endpoint.data.generation)
        throw new Error(
          `The engine restarted during ${kind}. Run the request again with the current engine.`,
        );
      return { value, elapsedMs: performance.now() - started };
    } catch (error) {
      if (timeout.aborted)
        throw new Error(
          kind === "ranking"
            ? "Ranking timed out. Try fewer or shorter documents."
            : kind === "classification"
              ? "Classification timed out. Try fewer label prompts."
              : kind === "generation"
                ? "Text generation timed out. Try shorter text."
                : "Prediction timed out. Try shorter text.",
        );
      if (entry.cancelled)
        throw new Error(
          kind === "ranking"
            ? "Ranking stopped."
            : kind === "classification"
              ? "Classification stopped."
              : kind === "generation"
                ? "Text generation stopped."
                : "Prediction stopped.",
        );
      throw error;
    } finally {
      timeout.removeEventListener("abort", timedOut);
      if (active.get(requestId) === entry) active.delete(requestId);
    }
  }

  return {
    async classifyOrvletEngineImage(raw) {
      const request = orvletImageClassificationRequestSchema.parse(raw);
      const { value, elapsedMs } = await correlated(
        request.requestId,
        "classification",
        "/multimodal/classify",
        {
          model: request.model,
          image: {
            id: "image",
            type: "image",
            content: request.image.dataBase64,
            mimeType: request.image.mimeType,
          },
          labels: request.labels,
        },
        (response) => {
          const parsed = orvletImageClassificationWireSchema.safeParse(response);
          if (!parsed.success || !validateImageClassification(parsed.data, request))
            throw new Error(
              "The Orvlet Engine returned classification results that do not match this request.",
            );
          return parsed.data;
        },
      );
      return orvletImageClassificationResultSchema.parse({
        ...value,
        requestId: request.requestId,
        elapsedMs,
      });
    },
    async cancelOrvletEngineImageClassification(requestId) {
      if (!orvletRelevanceRequestIdSchema.safeParse(requestId).success)
        throw new Error("Invalid classification request ID.");
      if (!engine) throw new Error(UNAVAILABLE);
      const entry = active.get(requestId);
      return entry?.kind === "classification" ? stop(entry) : false;
    },
    async rankOrvletEngineDocuments(raw) {
      const parsed = orvletRelevanceRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error(
          parsed.error.issues[0]?.message ?? "Check the checkpoint, query and documents.",
        );
      const request = parsed.data;
      const { value: result, elapsedMs } = await correlated(
        request.requestId,
        "ranking",
        "/rerank",
        {
          model: request.model,
          query: request.query,
          documents: request.documents,
          return_documents: true,
        },
        (rawResponse) => {
          const value = wireSchema.safeParse(rawResponse);
          if (!value.success) throw new Error(INVALID_RESULT);
          const result = value.data;
          const indices = new Set(result.results.map((item) => item.index));
          if (
            result.model !== request.model ||
            result.results.length !== request.documents.length ||
            indices.size !== request.documents.length ||
            result.usage.prompt_tokens !== result.usage.total_tokens ||
            result.results.some((item, index, all) => {
              const previous = all[index - 1];
              return (
                item.document.text !== request.documents[item.index] ||
                (result.scoring === "bert-cross-encoder-sigmoid" &&
                  (item.relevance_score < 0 || item.relevance_score > 1)) ||
                (previous !== undefined &&
                  (item.relevance_score > previous.relevance_score ||
                    (item.relevance_score === previous.relevance_score &&
                      item.index < previous.index)))
              );
            })
          )
            throw new Error(INVALID_RESULT);
          return result;
        },
      );
      return orvletRelevanceResultSchema.parse({
        requestId: request.requestId,
        model: result.model,
        scoring: result.scoring,
        results: result.results.map((item) => ({
          index: item.index,
          score: item.relevance_score,
          text: item.document.text,
        })),
        promptTokens: result.usage.prompt_tokens,
        elapsedMs,
      });
    },
    async cancelOrvletEngineDocumentRanking(requestId) {
      if (!orvletRelevanceRequestIdSchema.safeParse(requestId).success)
        throw new Error("Invalid ranking request ID.");
      if (!engine) throw new Error(UNAVAILABLE);
      const entry = active.get(requestId);
      return entry?.kind === "ranking" ? stop(entry) : false;
    },
    ...createOrvletEngineTextTaskOperations({
      request: correlated,
      async cancel(requestId, kind) {
        if (!orvletRelevanceRequestIdSchema.safeParse(requestId).success)
          throw new Error(`Invalid ${kind} request ID.`);
        if (!engine) throw new Error(UNAVAILABLE);
        const entry = active.get(requestId);
        return entry?.kind === kind ? stop(entry) : false;
      },
    }),
  };
}
