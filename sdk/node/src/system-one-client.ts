// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import {
  decodeSystemOneResult, encodeSystemOneRequest, OrvletSystemOneError,
  type SystemOneQuestions, type SystemOneRequest, type SystemOneResult,
} from "./system-one.js";

/** An explicit endpoint/model client; one attempt, no downloads, routing or hidden retries. */
export class OrvletSystemOneClient {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  constructor(private readonly options: { url: string; token?: string; timeoutMs?: number }) {
    const url = new URL(options.url);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new OrvletSystemOneError("invalid_endpoint", "Use an explicit HTTPS or HTTP loopback origin without credentials, path, query or fragment.");
    }
    if (options.token !== undefined && (!options.token.trim() || /[\r\n]/u.test(options.token))) throw new OrvletSystemOneError("invalid_token", "The explicit token must be nonblank and contain no line breaks.");
    this.endpoint = `${url.origin}/v1/systemone`;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 600_000) throw new OrvletSystemOneError("invalid_timeout", "timeoutMs must be between 1 and 600000.");
  }

  async evaluate<const Q extends SystemOneQuestions>(request: SystemOneRequest<Q>, options: { signal?: AbortSignal } = {}): Promise<SystemOneResult<Q>> {
    const body = encodeSystemOneRequest(request);
    // Validate against the immutable serialized snapshot, even if callers edit their objects
    // while inference is pending. No credential is copied into that snapshot.
    const snapshot = JSON.parse(body) as SystemOneRequest<Q>;
    const cancellation = requestCancellation(this.timeoutMs, options.signal);
    const { signal } = cancellation;
    try {
      signal.throwIfAborted();
      const response = await fetch(this.endpoint, {
        method: "POST", body, signal, redirect: "manual",
        headers: { "content-type": "application/json", ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}) },
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new OrvletSystemOneError("redirect_refused", "Decision endpoint redirects are refused.", response.status);
      }
      const bytes: Uint8Array[] = [];
      let length = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new OrvletSystemOneError("invalid_response", "The endpoint returned no response body.", response.status);
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 256 * 1024) {
            await reader.cancel();
            throw new OrvletSystemOneError("response_too_large", "The decision response exceeds 256 KiB.", response.status);
          }
          bytes.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      const merged = new Uint8Array(length);
      let offset = 0;
      for (const chunk of bytes) { merged.set(chunk, offset); offset += chunk.length; }
      let data: unknown;
      try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(merged)); }
      catch { throw new OrvletSystemOneError("invalid_response", "The endpoint returned invalid JSON.", response.status); }
      if (!response.ok) {
        // Do not mirror provider messages, which can contain input text or credentials.
        throw new OrvletSystemOneError("http_error", `The decision endpoint refused the request (HTTP ${response.status}).`, response.status);
      }
      return decodeSystemOneResult(data, snapshot);
    } finally { cancellation.dispose(); }
  }
}

/** Forward cancellation using APIs available in every supported Node 20 release. */
function requestCancellation(timeoutMs: number, caller?: AbortSignal) {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const sources = caller ? [caller, timeout] : [timeout];
  const forwards = sources.map((source) => () => controller.abort(source.reason));
  sources.forEach((source, i) => {
    if (source.aborted) controller.abort(source.reason);
    else source.addEventListener("abort", forwards[i]!, { once: true });
  });
  return {
    signal: controller.signal,
    dispose: () => sources.forEach((source, i) => source.removeEventListener("abort", forwards[i]!)),
  };
}
