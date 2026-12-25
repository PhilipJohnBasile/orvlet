// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Background Responses (specs/openai-responses-hosted-tools.md, "Background responses"; OpenAI
// background mode guide). A non-streamed `POST …/responses` whose invocation context carries
// `metadata.responsesBackground` is sent with `background: true` and `store: true`; the response id
// is reported to the caller before anything else happens (so it can be recorded durably), then the
// response is polled with `GET …/responses/{id}` until it reaches a terminal status, and the final
// response object is handed to the SDK as if the request had answered directly. With
// `resumeResponseId` no new response is created: the given one is polled. Cancellation sends
// `POST …/responses/{id}/cancel` once. A response the provider no longer has (404) is reported as
// expired; nothing is ever re-sent, retried silently or moved to another response.
import { getCurrentModelInvocationContext } from "@orvlet/contracts";

type ProviderFetch = typeof globalThis.fetch;

export const RESPONSES_BACKGROUND_TERMINAL = new Set(["completed", "failed", "cancelled", "incomplete"]);
const DEFAULT_POLL_MS = 500;
const DEFAULT_MAX_POLL_MS = 5_000;
const DEFAULT_DEADLINE_MS = 30 * 60_000;

/** What the caller passes in `metadata.responsesBackground` of the invocation context. */
export interface ResponsesBackgroundControl {
  /** Poll this existing background response instead of creating one. */
  resumeResponseId?: string;
  /** Called with the id of a newly created background response before it is polled. */
  onCreated?: (responseId: string) => void | Promise<void>;
  /** Called with each status seen while polling. */
  onStatus?: (responseId: string, status: string) => void;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  deadlineMs?: number;
}

export type ResponsesBackgroundFailure = "expired" | "cancelled" | "deadline" | "streaming";

export class ResponsesBackgroundError extends Error {
  constructor(
    readonly reason: ResponsesBackgroundFailure,
    readonly responseId: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ResponsesBackgroundError";
  }
}

function controlOf(): ResponsesBackgroundControl | undefined {
  const value = getCurrentModelInvocationContext()?.metadata?.responsesBackground;
  return value && typeof value === "object" ? (value as ResponsesBackgroundControl) : undefined;
}

function urlOf(input: Parameters<ProviderFetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function headersOf(init: RequestInit | undefined): Headers {
  const headers = new Headers(init?.headers);
  headers.delete("content-length");
  return headers;
}

const wait = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Wraps a provider fetch so background-marked Responses requests are created and polled through
 * `http` (plain HTTP even when the provider uses the WebSocket transport). Every other request goes
 * to `normal` unchanged.
 */
export function createResponsesBackgroundFetch(normal: ProviderFetch, http: ProviderFetch = normal): ProviderFetch {
  return (async (input: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    const url = urlOf(input);
    const control = controlOf();
    if (!control || (init?.method ?? "GET").toUpperCase() !== "POST" || !/\/responses\/?$/u.test(new URL(url).pathname)) {
      return normal(input, init);
    }
    const base = url.replace(/\/responses\/?$/u, "/responses");
    const signal = init?.signal ?? undefined;
    const headers = headersOf(init);
    let responseId = control.resumeResponseId;
    if (!responseId) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.stream === true) {
        throw new ResponsesBackgroundError("streaming", undefined, "Background responses are polled; send the request without streaming.");
      }
      const created = await http(base, { ...init, headers, body: JSON.stringify({ ...body, background: true, store: true, stream: false }) });
      if (!created.ok) return created;
      const json = (await created.json()) as { id?: unknown; status?: unknown };
      if (typeof json.id !== "string") throw new Error("The provider did not return a background response id.");
      responseId = json.id;
      await control.onCreated?.(responseId);
      if (typeof json.status === "string" && RESPONSES_BACKGROUND_TERMINAL.has(json.status)) return finalResponse(json);
    }
    const id = responseId;
    const deadline = Date.now() + (control.deadlineMs ?? DEFAULT_DEADLINE_MS);
    let interval = control.pollIntervalMs ?? DEFAULT_POLL_MS;
    let cancelled = false;
    const cancel = async () => {
      if (cancelled) return;
      cancelled = true;
      await http(`${base}/${encodeURIComponent(id)}/cancel`, { method: "POST", headers }).catch(() => undefined);
    };
    try {
      for (;;) {
        const polled = await http(`${base}/${encodeURIComponent(id)}`, { method: "GET", headers, ...(signal ? { signal } : {}) });
        if (polled.status === 404) {
          throw new ResponsesBackgroundError("expired", id, `The background response ${id} is no longer available from the provider (expired or deleted); nothing was re-sent.`);
        }
        if (!polled.ok) return polled;
        const json = (await polled.json()) as { status?: unknown };
        const status = typeof json.status === "string" ? json.status : "unknown";
        control.onStatus?.(id, status);
        if (status === "cancelled") throw new ResponsesBackgroundError("cancelled", id, `The background response ${id} was cancelled.`);
        if (RESPONSES_BACKGROUND_TERMINAL.has(status)) return finalResponse(json);
        if (Date.now() > deadline) {
          await cancel();
          throw new ResponsesBackgroundError("deadline", id, `The background response ${id} did not finish in time and was cancelled.`);
        }
        await wait(interval, signal);
        interval = Math.min(Math.round(interval * 1.5), control.maxPollIntervalMs ?? DEFAULT_MAX_POLL_MS);
      }
    } catch (error) {
      if (signal?.aborted) await cancel();
      throw error;
    }
  }) as ProviderFetch;
}

function finalResponse(json: unknown): Response {
  return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
}
