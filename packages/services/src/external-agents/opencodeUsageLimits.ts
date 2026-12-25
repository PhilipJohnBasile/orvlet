// Best-effort connected-server usage and rate-limit snapshot reader for OpenCode 2.x
// (specs/external-agents.md, WS-2F). Bounded, non-blocking, no hidden retries, never logs credentials.
import {
  OPENCODE_SERVER_DEFAULT_USERNAME,
  parseOpenCodeUsageLimitsResponse,
  validateOpenCodeServerUrl,
  type OpenCodeServerUsageLimits,
} from "@orvlet/shared/opencode-server";
import type { OpenCodeServerFetch } from "./opencodeServerClient.js";

const DEFAULT_USAGE_LIMITS_TIMEOUT_MS = 5_000;
const MAX_USAGE_LIMITS_BYTES = 512 * 1024;

function basicAuthHeader(password: string | undefined): Record<string, string> {
  if (!password) return {};
  return {
    authorization: `Basic ${Buffer.from(`${OPENCODE_SERVER_DEFAULT_USERNAME}:${password}`, "utf8").toString("base64")}`,
  };
}

async function readBoundedText(response: {
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
  headers?: { get(name: string): string | null };
}): Promise<string | undefined> {
  const declared = Number(response.headers?.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_USAGE_LIMITS_BYTES) return undefined;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > MAX_USAGE_LIMITS_BYTES) {
          await reader.cancel();
          return undefined;
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  return Buffer.byteLength(text, "utf8") <= MAX_USAGE_LIMITS_BYTES ? text : undefined;
}

/**
 * Queries `/api/experimental/usage/limits` on a configured OpenCode server.
 * - 404/405 or HTML response: returns `undefined` (unsupported by this server build).
 * - 401/403 or `data: null`: returns `{ available: false, reason: "unauthenticated", ... }`.
 * - Network/timeout/5xx/redirect: returns `{ available: false, reason: "probe_failed", ... }`.
 */
export async function readOpenCodeServerUsageLimits(options: {
  url: string;
  directory?: string;
  password?: string;
  fetchImpl?: OpenCodeServerFetch;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<OpenCodeServerUsageLimits | undefined> {
  const check = validateOpenCodeServerUrl(options.url);
  if (!check.ok || !check.normalized) return undefined;
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as OpenCodeServerFetch);
  const timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_LIMITS_TIMEOUT_MS;
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const query = options.directory
    ? `?location[directory]=${encodeURIComponent(options.directory)}`
    : "";
  const endpoint = `${check.normalized}/api/experimental/usage/limits${query}`;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Awaited<ReturnType<OpenCodeServerFetch>>;
  try {
    response = await fetchImpl(endpoint, {
      method: "GET",
      headers: { accept: "application/json", ...basicAuthHeader(options.password) },
      redirect: "manual",
      signal,
    });
  } catch {
    return { available: false, reason: "probe_failed", checkedAt, windows: [] };
  }
  if (response.status === 404 || response.status === 405) return undefined;
  if (response.status === 401 || response.status === 403) {
    return { available: false, reason: "unauthenticated", checkedAt, windows: [] };
  }
  if (response.status >= 300 && response.status < 400) {
    return { available: false, reason: "probe_failed", checkedAt, windows: [] };
  }
  if (!response.ok) {
    return { available: false, reason: "probe_failed", checkedAt, windows: [] };
  }
  const contentType = response.headers?.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) return undefined;
  const text = await readBoundedText(response).catch(() => undefined);
  if (!text) return { available: false, reason: "probe_failed", checkedAt, windows: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parseOpenCodeUsageLimitsResponse(parsed, { checkedAt });
}
