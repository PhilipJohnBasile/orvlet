// Main-side fetch of an approved remote image, audio or video URL (specs/media-url-fetch-guard.md, row 2414). Everything goes
// through fetchMediaUrlGuarded, so every hop (including each redirect) is validated and the connection is pinned to the checked
// address. The renderer receives a data URL, never a request it made itself. Electron-free so it can be tested.
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { fetchMediaUrlGuarded, type MediaHostResolver, type MediaUrlRefusal } from "./mediaUrlGuard.js";

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 15_000;
const ALLOWED_TYPE = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|audio\/[\w.+-]+|video\/[\w.+-]+)$/iu;

export type MediaFetchResult =
  | { ok: true; mimeType: string; dataUrl: string }
  | { ok: false; reason: MediaUrlRefusal | "notMedia" | "tooLarge" };

type FetchHop = (url: URL, address: string, signal?: AbortSignal) => Promise<Response>;

/** One request with redirects off, connected to the already validated address (Host and TLS name stay the URL's). */
export const pinnedHop: FetchHop = (url, address, signal) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    if (signal?.aborted) {
      finishReject(signal.reason ?? new Error("aborted"));
      return;
    }
    const family = address.includes(":") ? 6 : 4;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(
      url,
      {
        method: "GET",
        headers: { accept: "image/*,audio/*,video/*", "user-agent": "Orvlet", referer: "" },
        timeout: MEDIA_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
        lookup: (
          _host: string,
          lookupOptions: { all?: boolean } | ((...args: unknown[]) => void),
          callback?: (...args: unknown[]) => void,
        ) => {
          const done = typeof lookupOptions === "function" ? lookupOptions : callback;
          const all = typeof lookupOptions === "object" && lookupOptions !== null && lookupOptions.all === true;
          if (all) done?.(null, [{ address, family }]);
          else done?.(null, address, family);
        },
      } as Parameters<typeof httpRequest>[1],
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599) {
            res.destroy();
            finishReject(new Error(`invalid HTTP status ${status}`));
            return;
          }
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers as IncomingHttpHeaders)) {
            if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
            else if (value !== undefined) headers.set(key, value);
          }
          if (status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400)) {
            // Destroy body-less and redirect responses immediately so an endless 3xx body cannot drain bandwidth/CPU.
            res.destroy();
            finishResolve(new Response(null, { status, headers }));
            return;
          }
          const onAbort = () => res.destroy(new Error("timeout"));
          if (signal) {
            if (signal.aborted) {
              res.destroy(new Error("timeout"));
              finishReject(new Error("timeout"));
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            res.once("close", () => signal.removeEventListener("abort", onAbort));
          }
          finishResolve(new Response(Readable.toWeb(res) as ReadableStream, { status, headers }));
        } catch (error) {
          res.destroy();
          finishReject(error);
        }
      },
    );
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      req.destroy();
      finishReject(new Error("unexpected HTTP upgrade"));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", finishReject);
    req.on("close", () => finishReject(new Error("connection closed before response")));
    req.end();
  });

export async function fetchMediaDataUrl(
  raw: string,
  options: {
    resolve?: MediaHostResolver;
    isAllowedUrl?: (url: string) => boolean | Promise<boolean>;
    fetchHop?: FetchHop;
    maxBytes?: number;
    timeoutMs?: number;
  } = {},
): Promise<MediaFetchResult> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  const timeoutMs = options.timeoutMs ?? MEDIA_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const hop = options.fetchHop ?? pinnedHop;
  const result = await fetchMediaUrlGuarded(raw, {
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(options.isAllowedUrl ? { isAllowedUrl: options.isAllowedUrl } : {}),
    fetchHop: (url, address) => hop(url, address, deadline),
  });
  if (!result.ok) return result;
  const { response } = result;
  const mimeType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (response.status !== 200 || !ALLOWED_TYPE.test(mimeType)) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: response.status === 200 ? "notMedia" : "failed" };
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "tooLarge" };
  }
  const reader = response.body?.getReader();
  if (!reader) return { ok: false, reason: "failed" };
  const onDeadline = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (deadline.aborted) {
    await reader.cancel().catch(() => undefined);
    return { ok: false, reason: "failed" };
  }
  deadline.addEventListener("abort", onDeadline, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "failed" };
      }
      if (deadline.aborted) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "failed" };
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "tooLarge" };
      }
      chunks.push(chunk.value);
    }
  } finally {
    deadline.removeEventListener("abort", onDeadline);
  }
  return { ok: true, mimeType, dataUrl: `data:${mimeType};base64,${Buffer.concat(chunks).toString("base64")}` };
}
