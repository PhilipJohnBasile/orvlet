// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Structured MCP transport error classification, single-retry Streamable HTTP recovery rules,
// 3-strike consecutive network failure circuit breaker, bounded background recovery/restart
// runners, and single-flight tools/list refresh coordination (specs/mcp-list-caching.md, row 3322).

import {
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
} from "@modelcontextprotocol/client";
import type { Logger, McpCallToolOptions, McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import type { McpServerFailureKind } from "@orvlet/shared";
import { getErrorCode, isAbortFailure, isNetworkFailure } from "../model/failure-inspection.js";
import type { McpServerToolSnapshot } from "./tool-catalog-cache.js";

/** Internal call option extension passed by `pool.ts` so released leases never replay calls. */
export interface InternalMcpCallToolOptions extends McpCallToolOptions {
  retryAllowed?: () => boolean;
}

/** Structural subset of `McpServerRecord` avoiding any import cycle back into adapter layers. */
export interface SnapshotServerRecordLike {
  config: McpServerConfig;
  status: McpServerStatus;
  tools: McpToolDescriptor[];
  connecting?: Promise<McpServerStatus>;
}

export const MCP_TERMINAL_NETWORK_FAILURE_LIMIT = 3;
export const MCP_RECONNECT_WAIT_MS = 10_000;
export const MCP_RECOVERY_MAX_ATTEMPTS = 5;
export const MCP_RECOVERY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const MCP_BUILTIN_RESTART_LIMIT = 5;
export const MCP_BUILTIN_RESTART_WINDOW_MS = 10 * 60_000;
const TOOLS_LIST_REFRESH_MAX_ATTEMPTS = 3;
const TOOLS_LIST_REFRESH_BACKOFF_MS = [1_000, 2_000] as const;

const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;
const JSON_RPC_CONNECTION_CLOSED_CODE = -32000;
const SESSION_EXPIRED_BODY =
  /Server not initialized|No valid session ID|Mcp-Session-Id header is required/i;
const CONNECTION_CLOSED_MESSAGE = /Connection closed/i;

export type McpTransportErrorKind = "session_expired" | "stream_open_failed" | "other";

export function classifyTransportError(
  error: unknown,
  input: { sessionId: string | undefined },
): McpTransportErrorKind {
  const httpError = asSdkHttpErrorLike(error);
  if (!httpError) return "other";
  if (httpError.code === SdkErrorCode.ClientHttpFailedToOpenStream) return "stream_open_failed";
  return isSessionExpiredHttpError(httpError, input.sessionId !== undefined)
    ? "session_expired"
    : "other";
}

export function isRetryableCallError(
  error: unknown,
  input: { type: McpServerConfig["type"]; hadSessionId: boolean },
): boolean {
  if (input.type !== "http") return false;
  const httpError = asSdkHttpErrorLike(error);
  if (httpError) return isSessionExpiredHttpError(httpError, input.hadSessionId);
  return isSdkConnectionClosedError(error) || isProtocolConnectionClosedError(error);
}

export function isSseStreamError(error: unknown): boolean {
  return (
    error instanceof SseError ||
    (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "SseError")
  );
}

export function isBuiltinStdioServer(
  config: Pick<McpServerConfig, "type" | "source">,
  serverName?: string,
): boolean {
  return config.type === "stdio" && (config.source?.kind === "builtin" || serverName === "node_repl");
}

export function shouldRetainCatalogOnFailure(
  config: Pick<McpServerConfig, "type" | "source">,
  status: Pick<McpServerStatus, "status" | "failureKind">,
  serverName?: string,
): boolean {
  if (status.status !== "failed") return false;
  if (status.failureKind === "oauth_authorization_failed") return true;
  return status.failureKind === "unexpected_disconnect" && isBuiltinStdioServer(config, serverName);
}

/** Wraps `fetch` and `text/event-stream` bodies to detect 3 consecutive network failures. */
export function countNetworkFailures(
  send: typeof globalThis.fetch,
  onExhausted: () => void,
  limit = MCP_TERMINAL_NETWORK_FAILURE_LIMIT,
): typeof globalThis.fetch {
  const threshold = Math.max(1, Math.floor(limit));
  let failures = 0;
  const fail = (error: unknown) => {
    if (isAbortFailure(error) || !isNetworkFailure(getErrorCode(error))) return;
    failures += 1;
    if (failures < threshold) return;
    failures = 0;
    onExhausted();
  };
  return (async (input, init) => {
    let response: Response;
    try {
      response = await send(input, init);
    } catch (error) {
      fail(error);
      throw error;
    }
    failures = 0;
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      return response;
    }
    return new Response(observeStreamErrors(response.body, fail), {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  }) as typeof globalThis.fetch;
}

/** Sliding 10-minute window capping automatic restarts of `builtin` stdio servers at 5. */
export class BuiltinRestartTracker {
  private readonly timestamps = new Map<string, number[]>();

  admit(name: string, config: McpServerConfig, logger?: Logger): boolean {
    if (!isBuiltinStdioServer(config, name)) return false;
    const now = Date.now();
    const recent = (this.timestamps.get(name) ?? []).filter(
      (ts) => now - ts < MCP_BUILTIN_RESTART_WINDOW_MS,
    );
    const admitted = recent.length < MCP_BUILTIN_RESTART_LIMIT;
    if (admitted) recent.push(now);
    else {
      logger?.warn("MCP built-in server restart limit reached", {
        event: "mcp.server.restart.limit_reached",
        mcpServerName: name,
        restartCount: recent.length,
        windowMs: MCP_BUILTIN_RESTART_WINDOW_MS,
      });
    }
    this.timestamps.set(name, recent);
    return admitted;
  }

  reset(name: string): void {
    this.timestamps.delete(name);
  }
}

/** Builds adapter tool snapshots honoring catalog retention rules. */
export function buildAdapterToolSnapshot(
  records: ReadonlyMap<string, SnapshotServerRecordLike>,
  toolVersions: ReadonlyMap<string, number>,
): Record<string, McpServerToolSnapshot> {
  const result: Record<string, McpServerToolSnapshot> = {};
  for (const [name, record] of records.entries()) {
    const version = toolVersions.get(name);
    const retainsTools =
      record.status.status === "connected" ||
      (record.status.status === "connecting" && record.tools.length > 0) ||
      shouldRetainCatalogOnFailure(record.config, record.status, name);
    result[name] = {
      status: record.status,
      ...(retainsTools ? { tools: [...record.tools] } : {}),
      ...(retainsTools && version !== undefined ? { toolsVersion: String(version) } : {}),
    };
  }
  return result;
}

/** Waits up to `timeoutMs` for an active `connecting` record to settle or enter OAuth. */
export async function waitForServerConnection(input: {
  name: string;
  records: ReadonlyMap<string, SnapshotServerRecordLike>;
  onSnapshotChanged: (listener: () => void) => () => void;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ timedOut: boolean }> {
  input.signal?.throwIfAborted();
  const record = input.records.get(input.name);
  if (!record?.connecting || record.status.status !== "connecting" || record.status.authorization) {
    return { timedOut: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let unsub: (() => void) | undefined;
  try {
    return await new Promise<{ timedOut: boolean }>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (outcome: { timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        resolvePromise(outcome);
      };
      unsub = input.onSnapshotChanged(() => {
        const cur = input.records.get(input.name);
        if (!cur || cur.status.status !== "connecting" || cur.status.authorization) {
          finish({ timedOut: false });
        }
      });
      void record.connecting?.then(() => finish({ timedOut: false }), () => finish({ timedOut: false }));
      timer = setTimeout(() => finish({ timedOut: true }), Math.max(0, Math.floor(input.timeoutMs)));
      timer.unref?.();
      if (input.signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          rejectPromise(
            input.signal?.reason instanceof Error
              ? input.signal.reason
              : new Error("Wait for MCP server aborted"),
          );
        };
        if (input.signal.aborted) onAbort();
        else input.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) input.signal?.removeEventListener("abort", onAbort);
    unsub?.();
  }
}

/** Executes bounded background recovery for HTTP/SSE (up to 5 attempts with backoff) or 1 builtin restart. */
export async function runBackgroundRecoveryLoop(input: {
  name: string;
  config: McpServerConfig;
  isBuiltin: boolean;
  backoffMs: readonly number[];
  signal: AbortSignal;
  isCurrent: () => boolean;
  closePrevious: () => Promise<void>;
  seatConnecting: () => void;
  openOnce: () => Promise<McpServerStatus>;
  commitFinalFailure: (lastStatus: McpServerStatus, failureKind: McpServerFailureKind) => McpServerStatus;
  initialStatus: McpServerStatus;
}): Promise<McpServerStatus> {
  await input.closePrevious();
  let lastStatus = input.initialStatus;
  const maxAttempts = input.isBuiltin ? 1 : MCP_RECOVERY_MAX_ATTEMPTS;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (input.signal.aborted || !input.isCurrent()) return lastStatus;
    input.seatConnecting();
    if (attempt > 0 && !input.isBuiltin) {
      const delayMs = input.backoffMs[Math.min(attempt - 1, input.backoffMs.length - 1)] ?? 0;
      if (delayMs > 0 && !(await waitWithSignal(delayMs, input.signal))) return lastStatus;
      if (!input.isCurrent()) return lastStatus;
    }
    lastStatus = await input.openOnce();
    if (lastStatus.status === "connected" || lastStatus.failureKind === "oauth_authorization_failed") {
      return lastStatus;
    }
  }
  if (!input.isCurrent()) return lastStatus;
  const kind: McpServerFailureKind = input.isBuiltin
    ? "unexpected_disconnect"
    : (lastStatus.failureKind ?? "connection_failed");
  return input.commitFinalFailure(lastStatus, kind);
}

/** Single-flight `tools/list` refresh coordinator with dirty-bit coalescing and 3-attempt backoff. */
export class ToolsListRefresher {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();

  markDirty(name: string): void { this.dirty.add(name); }
  consumeDirty(name: string): boolean { return this.dirty.delete(name); }
  clear(): void { this.dirty.clear(); this.inFlight.clear(); }

  schedule(input: {
    name: string;
    isCurrent: () => boolean;
    getSignal: () => AbortSignal | undefined;
    refreshOnce: () => Promise<void>;
    logger?: Logger;
  }): void {
    if (this.inFlight.has(input.name)) {
      this.dirty.add(input.name);
      return;
    }
    const task = (async () => {
      try {
        do {
          this.dirty.delete(input.name);
          for (let attempt = 0; attempt < TOOLS_LIST_REFRESH_MAX_ATTEMPTS; attempt++) {
            if (!input.isCurrent()) return;
            if (attempt > 0) {
              const delayMs =
                TOOLS_LIST_REFRESH_BACKOFF_MS[Math.min(attempt - 1, TOOLS_LIST_REFRESH_BACKOFF_MS.length - 1)] ?? 1_000;
              await waitWithSignal(delayMs, input.getSignal());
            }
            try {
              await input.refreshOnce();
              break;
            } catch (error) {
              if (attempt === TOOLS_LIST_REFRESH_MAX_ATTEMPTS - 1) {
                this.dirty.add(input.name);
                input.logger?.warn("MCP tools/list refresh failed; keeping previous snapshot", {
                  error: error instanceof Error ? error.message : String(error),
                  event: "mcp.tools_list.refresh_failed",
                  mcpServerName: input.name,
                });
              }
            }
          }
        } while (this.dirty.has(input.name) && input.isCurrent());
      } finally {
        this.inFlight.delete(input.name);
      }
    })();
    this.inFlight.set(input.name, task);
    task.catch(() => undefined);
  }
}

export function waitWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(value);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface SdkHttpErrorLike { code: unknown; status: number; data?: { text?: unknown }; }

function asSdkHttpErrorLike(error: unknown): SdkHttpErrorLike | undefined {
  if (error instanceof SdkHttpError) {
    return { code: error.code, status: error.status, data: error.data as { text?: unknown } | undefined };
  }
  if (typeof error !== "object" || error === null) return undefined;
  const r = error as { name?: unknown; mcpBrand?: unknown; code?: unknown; status?: unknown; data?: unknown };
  if ((r.name === "SdkHttpError" || r.mcpBrand === "mcp.SdkHttpError") && typeof r.status === "number") {
    return { code: r.code, status: r.status, data: r.data as { text?: unknown } | undefined };
  }
  return undefined;
}

function isSessionExpiredHttpError(error: SdkHttpErrorLike, hadSessionId: boolean): boolean {
  if (error.code !== SdkErrorCode.ClientHttpNotImplemented) return false;
  if (error.status === HTTP_NOT_FOUND) return hadSessionId;
  const text = error.data?.text;
  return error.status === HTTP_BAD_REQUEST && typeof text === "string" && SESSION_EXPIRED_BODY.test(text);
}

function isSdkConnectionClosedError(error: unknown): boolean {
  if (error instanceof SdkError) return error.code === SdkErrorCode.ConnectionClosed;
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === SdkErrorCode.ConnectionClosed;
}

function isProtocolConnectionClosedError(error: unknown): boolean {
  if (error instanceof ProtocolError) {
    return error.code === JSON_RPC_CONNECTION_CLOSED_CODE && CONNECTION_CLOSED_MESSAGE.test(error.message);
  }
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ProtocolError" &&
    (error as { code?: unknown }).code === JSON_RPC_CONNECTION_CLOSED_CODE &&
    typeof (error as { message?: unknown }).message === "string" &&
    CONNECTION_CLOSED_MESSAGE.test((error as { message: string }).message)
  );
}

function observeStreamErrors(
  body: ReadableStream<Uint8Array>,
  onError: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        onError(error);
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
