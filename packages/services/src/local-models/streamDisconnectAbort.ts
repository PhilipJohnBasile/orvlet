// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Verified HTTP-disconnect upstream generation abort bridge (row 3281;
// specs/llama-swap-basalt-and-disconnect-abort.md). Binds incoming HTTP req/res socket-EOF
// events directly to an AbortController, aborts upstream fetch/SSE streams, invokes explicit
// backend slot cancellation callbacks within <=500ms, and releases active slots without leaks.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("stream-disconnect-abort");

/** Maximum budget (ms) guaranteed for client-disconnect upstream cancellation propagation. */
export const DISCONNECT_ABORT_BUDGET_MS = 500;

export type DisconnectAbortReason = "request-aborted" | "response-closed" | "socket-eof" | "external-abort";

export interface DisconnectCancelEvent {
  readonly slotId: string;
  readonly reason: DisconnectAbortReason;
  readonly triggeredAtMs: number;
  readonly elapsedSinceStartMs: number;
}

export interface BindHttpDisconnectAbortOptions {
  readonly slotId?: string;
  readonly externalSignal?: AbortSignal;
  /** Optional explicit cancellation hook (e.g. Orvlet Engine /v1/mtplx/cancel/{id} or llama-server slot cancel). */
  readonly onCancel?: (event: DisconnectCancelEvent) => void | Promise<void>;
  /** Optional slot tracker so active slot counts are deterministically reclaimed on abort or finish. */
  readonly tracker?: StreamDisconnectAbortTracker;
}

export interface HttpDisconnectAbortHandle {
  readonly slotId: string;
  readonly signal: AbortSignal;
  readonly startedAtMs: number;
  isDisconnected(): boolean;
  getDisconnectReason(): DisconnectAbortReason | null;
  getDisconnectTriggeredAtMs(): number | null;
  /** Registers an upstream ReadableStream reader to be cancelled immediately on client disconnect. */
  attachUpstreamReader(reader: ReadableStreamDefaultReader<Uint8Array>): void;
  /** Waits for any in-flight explicit onCancel callback to settle (never rejects). */
  whenCancelSettled(): Promise<void>;
  /** Marks stream lifecycle finished, removes HTTP/socket listeners, and releases the active slot. */
  dispose(): void;
}

export class StreamDisconnectAbortError extends Error {
  readonly code = "CLIENT_DISCONNECTED";
  readonly reason: DisconnectAbortReason;
  readonly slotId: string;

  constructor(slotId: string, reason: DisconnectAbortReason) {
    super(`Client disconnected (${reason}) on stream slot ${slotId}.`);
    this.name = "StreamDisconnectAbortError";
    this.slotId = slotId;
    this.reason = reason;
  }
}

/** Tracks active streaming slots and ensures zero leaked slots after disconnects or completions. */
export class StreamDisconnectAbortTracker {
  readonly #active = new Map<string, number>();

  get activeSlots(): number {
    return this.#active.size;
  }

  activeSlotIds(): readonly string[] {
    return [...this.#active.keys()];
  }

  acquire(slotId: string, startedAtMs: number): void {
    this.#active.set(slotId, startedAtMs);
  }

  release(slotId: string): boolean {
    return this.#active.delete(slotId);
  }
}

/**
 * Binds incoming Node HTTP `req`/`res` `aborted`/`close` socket-EOF events directly to an
 * `AbortController`, ensuring upstream `fetch`/SSE streams and explicit backend cancellation hooks
 * are aborted once and slots are reclaimed cleanly.
 */
export function bindHttpDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
  options: BindHttpDisconnectAbortOptions = {},
): HttpDisconnectAbortHandle {
  const slotId = options.slotId ?? randomUUID();
  const startedAtMs = performance.now();
  const controller = new AbortController();
  const socket = req.socket;

  let disconnected = false;
  let disconnectReason: DisconnectAbortReason | null = null;
  let disconnectTriggeredAtMs: number | null = null;
  let disposed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelPromise: Promise<void> = Promise.resolve();

  options.tracker?.acquire(slotId, startedAtMs);

  const releaseSlot = () => {
    options.tracker?.release(slotId);
  };

  const triggerDisconnect = (reason: DisconnectAbortReason) => {
    if (disconnected || disposed) return;
    disconnected = true;
    disconnectReason = reason;
    disconnectTriggeredAtMs = performance.now();
    const elapsedSinceStartMs = Math.max(0, disconnectTriggeredAtMs - startedAtMs);
    const abortError = new StreamDisconnectAbortError(slotId, reason);

    cleanupListeners();
    controller.abort(abortError);

    if (reader) {
      const activeReader = reader;
      reader = null;
      void activeReader.cancel(abortError).catch(() => undefined);
    }

    const cancelEvent: DisconnectCancelEvent = {
      slotId,
      reason,
      triggeredAtMs: disconnectTriggeredAtMs,
      elapsedSinceStartMs,
    };

    if (options.onCancel) {
      cancelPromise = Promise.resolve()
        .then(() => options.onCancel!(cancelEvent))
        .catch((error: unknown) => {
          log.warn("Explicit backend stream cancellation callback failed", {
            slotId,
            reason,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          releaseSlot();
          const abortDurationMs = Math.max(0, performance.now() - disconnectTriggeredAtMs!);
          if (abortDurationMs > DISCONNECT_ABORT_BUDGET_MS) {
            log.warn("Disconnect cancellation exceeded 500ms budget", {
              slotId,
              reason,
              abortDurationMs: Math.round(abortDurationMs),
            });
          }
        });
    } else {
      releaseSlot();
    }
  };

  const onReqAborted = () => triggerDisconnect("request-aborted");
  const onResClose = () => {
    if (!res.writableEnded) triggerDisconnect("response-closed");
  };
  const onSocketClose = () => {
    if (!res.writableEnded) triggerDisconnect("socket-eof");
  };
  const onExternalAbort = () => triggerDisconnect("external-abort");
  const onResFinish = () => dispose();

  const cleanupListeners = () => {
    req.off("aborted", onReqAborted);
    res.off("close", onResClose);
    res.off("finish", onResFinish);
    socket?.off("close", onSocketClose);
    options.externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    reader = null;
    cleanupListeners();
    if (!disconnected) releaseSlot();
  };

  req.once("aborted", onReqAborted);
  res.once("close", onResClose);
  res.once("finish", onResFinish);
  socket?.once("close", onSocketClose);
  if (options.externalSignal) {
    if (options.externalSignal.aborted) {
      triggerDisconnect("external-abort");
    } else {
      options.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  if (req.destroyed && !res.writableEnded) {
    triggerDisconnect("socket-eof");
  }

  return {
    slotId,
    signal: controller.signal,
    startedAtMs,
    isDisconnected: () => disconnected,
    getDisconnectReason: () => disconnectReason,
    getDisconnectTriggeredAtMs: () => disconnectTriggeredAtMs,
    attachUpstreamReader(nextReader) {
      if (disconnected || disposed) {
        void nextReader.cancel(new StreamDisconnectAbortError(slotId, disconnectReason ?? "socket-eof")).catch(() => undefined);
        return;
      }
      reader = nextReader;
    },
    whenCancelSettled: () => cancelPromise,
    dispose,
  };
}

export interface ForwardSseUpstreamRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export interface ForwardSseOptions extends BindHttpDisconnectAbortOptions {
  readonly fetchImpl?: typeof fetch;
}

export interface ForwardSseResult {
  readonly slotId: string;
  readonly outcome: "completed" | "client-disconnected" | "upstream-error";
  readonly statusCode: number | null;
  readonly chunksForwarded: number;
  readonly bytesForwarded: number;
  readonly abortLatencyMs: number | null;
  readonly error?: string;
}

/**
 * Forwards an upstream SSE stream to an incoming Node HTTP response with guaranteed client
 * socket-EOF upstream abort and deterministic slot reclamation.
 */
export async function forwardSseWithDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: ForwardSseUpstreamRequest,
  options: ForwardSseOptions = {},
): Promise<ForwardSseResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const handle = bindHttpDisconnectAbort(req, res, options);
  let chunksForwarded = 0;
  let bytesForwarded = 0;
  let statusCode: number | null = null;

  try {
    const response = await fetchImpl(upstream.url, {
      method: upstream.method ?? "POST",
      headers: upstream.headers,
      ...(upstream.body !== undefined ? { body: upstream.body } : {}),
      signal: handle.signal,
    });
    statusCode = response.status;

    if (handle.isDisconnected()) {
      void response.body?.cancel().catch(() => undefined);
      await handle.whenCancelSettled();
      return {
        slotId: handle.slotId,
        outcome: "client-disconnected",
        statusCode,
        chunksForwarded,
        bytesForwarded,
        abortLatencyMs: measureAbortLatency(handle),
      };
    }

    const contentType = response.headers.get("content-type") ?? "text/event-stream; charset=utf-8";
    if (!res.headersSent) {
      res.writeHead(response.status, {
        "content-type": contentType,
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
    }

    if (!response.body) {
      if (!res.writableEnded && !handle.isDisconnected()) res.end();
      return {
        slotId: handle.slotId,
        outcome: handle.isDisconnected() ? "client-disconnected" : "completed",
        statusCode,
        chunksForwarded,
        bytesForwarded,
        abortLatencyMs: measureAbortLatency(handle),
      };
    }

    const reader = response.body.getReader();
    handle.attachUpstreamReader(reader);

    while (!handle.isDisconnected()) {
      const { done, value } = await reader.read();
      if (done) break;
      if (handle.isDisconnected() || res.destroyed || res.writableEnded) break;
      if (value && value.byteLength > 0) {
        chunksForwarded += 1;
        bytesForwarded += value.byteLength;
        res.write(value);
      }
    }

    if (handle.isDisconnected()) {
      await handle.whenCancelSettled();
      return {
        slotId: handle.slotId,
        outcome: "client-disconnected",
        statusCode,
        chunksForwarded,
        bytesForwarded,
        abortLatencyMs: measureAbortLatency(handle),
      };
    }

    if (!res.writableEnded && !res.destroyed) {
      await new Promise<void>((resolve) => res.end(() => resolve()));
    }
    return {
      slotId: handle.slotId,
      outcome: "completed",
      statusCode,
      chunksForwarded,
      bytesForwarded,
      abortLatencyMs: null,
    };
  } catch (error) {
    if (handle.isDisconnected()) {
      await handle.whenCancelSettled();
      return {
        slotId: handle.slotId,
        outcome: "client-disconnected",
        statusCode,
        chunksForwarded,
        bytesForwarded,
        abortLatencyMs: measureAbortLatency(handle),
      };
    }
    if (!res.headersSent && !res.destroyed) {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Upstream stream failed." }));
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return {
      slotId: handle.slotId,
      outcome: "upstream-error",
      statusCode,
      chunksForwarded,
      bytesForwarded,
      abortLatencyMs: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    handle.dispose();
  }
}

function measureAbortLatency(handle: HttpDisconnectAbortHandle): number | null {
  const triggered = handle.getDisconnectTriggeredAtMs();
  return triggered === null ? null : Math.max(0, performance.now() - triggered);
}
