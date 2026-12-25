// Stateless DAV transport. Account owners supply credentials, cancellation and error presentation.
import { isPrivateNetworkHost } from "./remoteFiles.js";

export class DavTransportError extends Error {
  constructor(readonly code: "invalid" | "redirect" | "malformed" | "network") {
    super(`DAV transport refused the request (${code}).`);
  }
}

export function davUrl(raw: string, base?: URL): URL {
  let url: URL;
  try {
    if (!raw || /[\u0000-\u0020\u007f]/u.test(raw)) throw new Error();
    url = new URL(raw, base);
  } catch {
    throw new DavTransportError("invalid");
  }
  if (url.username || url.password || url.hash ||
      (base && url.origin !== base.origin) ||
      !(url.protocol === "https:" || (url.protocol === "http:" && isPrivateNetworkHost(url.hostname)))) {
    throw new DavTransportError("invalid");
  }
  return url;
}

/** Strong entity tags only; wildcard and weak tags cannot guard an update. */
export function isStrongDavEtag(value: string | null | undefined): value is string {
  return typeof value === "string" && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(value);
}

export async function davRequest(options: {
  fetch: typeof fetch;
  base: URL;
  url: string;
  signal: AbortSignal;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<Response> {
  const target = davUrl(options.url, options.base);
  let response: Response;
  try {
    response = await options.fetch(target, {
      method: options.method, headers: options.headers, body: options.body,
      signal: options.signal, redirect: "manual",
    });
  } catch {
    throw new DavTransportError("network");
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new DavTransportError("redirect");
  }
  return response;
}

/** Stop reading as soon as the response exceeds the bound, including chunked answers. */
export async function readDavBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new DavTransportError("malformed");
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new DavTransportError("malformed");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error instanceof DavTransportError ? error : new DavTransportError("network");
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
