// Link preview fetching in Main (specs/link-previews.md, "Fetching"). Electron-free so it can be
// tested against a fake site: no cookie jar, no session, no page rendering, bounded time and size,
// one DNS lookup per hop with the connection pinned to that address, and non-public addresses
// refused. The page image comes back as a data URL so the renderer never contacts the site.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import {
  checkLinkPreviewUrl,
  type LinkPreviewCard,
  type LinkPreviewPolicy,
  type LinkPreviewResult,
} from "@orvlet/shared";
import { isPublicUnicastAddress } from "./linkPreviewAddress.js";
import { PreviewError, readPreviewResponse, type PreviewResponse } from "./linkPreviewResponse.js";
import {
  LINK_PREVIEW_MAX_HTML_BYTES,
  parsePreviewMetadata,
  sniffPreviewImage,
} from "./linkPreviewMetadata.js";
export {
  LINK_PREVIEW_MAX_HTML_BYTES,
  decodeHtmlEntities,
  parsePreviewMetadata,
  sniffPreviewImage,
} from "./linkPreviewMetadata.js";

export const LINK_PREVIEW_TIMEOUT_MS = 5_000;
export const LINK_PREVIEW_MAX_IMAGE_BYTES = 1024 * 1024;
export const LINK_PREVIEW_MAX_REDIRECTS = 3;
export const LINK_PREVIEW_MAX_CONCURRENT = 4;
export const LINK_PREVIEW_CACHE_SIZE = 200;
export const LINK_PREVIEW_CACHE_TTL_MS = 60 * 60_000;
export const LINK_PREVIEW_FAILURE_TTL_MS = 10 * 60_000;
const USER_AGENT = "Orvlet link preview";

// ── Fetcher ──

export interface LinkPreviewFetcherOptions {
  getPolicy(): LinkPreviewPolicy;
  /** Resolves a host name to one address; defaults to the system resolver. */
  resolve?(hostname: string): Promise<{ address: string; family: 4 | 6 }>;
  /** Which resolved addresses may be contacted; defaults to public unicast only (tests override). */
  isAddressAllowed?(address: string): boolean;
  now?(): number;
  /**
   * The restricted profile's embed check (specs/restricted-profile.md), asked before every request
   * (page, each redirect hop and the image); false refuses the preview as not allowed.
   */
  isEmbedAllowed?(url: URL): Promise<boolean>;
  timeoutMs?: number;
  maxHtmlBytes?: number;
  maxImageBytes?: number;
}

interface CacheEntry {
  result: LinkPreviewResult;
  expiresAt: number;
}

export interface LinkPreviewFetcher {
  fetch(url: string): Promise<LinkPreviewResult>;
  clearCache(): void;
}

export function createLinkPreviewFetcher(options: LinkPreviewFetcherOptions): LinkPreviewFetcher {
  const now = options.now ?? Date.now;
  const isAddressAllowed = options.isAddressAllowed ?? isPublicUnicastAddress;
  const resolve =
    options.resolve ??
    (async (hostname: string) => {
      const found = await dnsLookup(hostname, { verbatim: true });
      return { address: found.address, family: found.family === 6 ? (6 as const) : (4 as const) };
    });
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<
    string,
    { result: Promise<LinkPreviewResult>; abort: AbortController }
  >();
  let generation = 0;
  let running = 0;
  const waiting: Array<() => void> = [];

  const acquire = async () => {
    if (running < LINK_PREVIEW_MAX_CONCURRENT) {
      running += 1;
      return;
    }
    await new Promise<void>((resolveSlot) => waiting.push(resolveSlot));
    running += 1;
  };
  const release = () => {
    running -= 1;
    waiting.shift()?.();
  };

  /** One GET to one pinned address; reads at most `maxBytes` (stopping early when `stopAt` says so). */
  const get = async (
    url: URL,
    accept: string,
    maxBytes: number,
    signal: AbortSignal,
    assertCurrent: (url: URL) => void,
    stopAt?: (text: string) => boolean,
  ): Promise<PreviewResponse> => {
    assertCurrent(url);
    if (options.isEmbedAllowed && !(await options.isEmbedAllowed(url))) throw new PreviewError("notAllowed");
    assertCurrent(url);
    const hostname = url.hostname.replace(/^\[(.*)\]$/u, "$1");
    let target: { address: string; family: 4 | 6 };
    const literal = isIP(hostname);
    try {
      target = literal
        ? { address: hostname, family: literal === 6 ? 6 : 4 }
        : await resolveWithSignal(resolve(hostname), signal);
    } catch {
      throw new PreviewError("network");
    }
    assertCurrent(url);
    signal.throwIfAborted();
    if (!isAddressAllowed(target.address)) throw new PreviewError("blockedAddress");
    const pinned: LookupFunction = (_host, lookupOptions, callback) => {
      if ((lookupOptions as { all?: boolean }).all) {
        (
          callback as unknown as (
            error: null,
            addresses: Array<{ address: string; family: number }>,
          ) => void
        )(null, [{ address: target.address, family: target.family }]);
      } else {
        callback(null, target.address, target.family);
      }
    };
    const requester = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise<PreviewResponse>((resolveResponse, reject) => {
      const request = requester(
        url,
        {
          method: "GET",
          lookup: pinned,
          signal,
          agent: false,
          headers: {
            Accept: accept,
            "Accept-Encoding": "identity",
            "User-Agent": USER_AGENT,
          },
        },
        (response) => {
          if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
            response.destroy();
            resolveResponse({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.alloc(0),
              truncated: false,
            });
            return;
          }
          void readPreviewResponse(response, maxBytes, signal, stopAt).then(
            resolveResponse,
            reject,
          );
        },
      );
      request.on("error", (error) => reject(signal.aborted ? new PreviewError("timeout") : error));
      request.end();
    });
  };

  /** Follows up to three redirects, re-checking the policy and the address at every hop. */
  const getFollowing = async (
    start: URL,
    accept: string,
    maxBytes: number,
    signal: AbortSignal,
    assertCurrent: (url: URL) => void,
    stopAt?: (text: string) => boolean,
  ): Promise<{ url: URL; response: PreviewResponse }> => {
    let url = start;
    for (let hop = 0; hop <= LINK_PREVIEW_MAX_REDIRECTS; hop += 1) {
      const response = await get(url, accept, maxBytes, signal, assertCurrent, stopAt);
      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        let next: string;
        try {
          next = new URL(response.headers.location, url).toString();
        } catch {
          throw new PreviewError("invalid");
        }
        const check = checkLinkPreviewUrl(next, options.getPolicy());
        if (!check.ok) throw new PreviewError(check.reason);
        url = check.url;
        continue;
      }
      if (response.status < 200 || response.status >= 300) throw new PreviewError("httpError");
      return { url, response };
    }
    throw new PreviewError("tooManyRedirects");
  };

  const fetchImage = async (
    raw: string,
    base: URL,
    signal: AbortSignal,
    assertCurrent: (url: URL) => void,
  ): Promise<string | undefined> => {
    let resolved: string;
    try {
      resolved = new URL(raw, base).toString();
    } catch {
      return undefined;
    }
    const check = checkLinkPreviewUrl(resolved, options.getPolicy());
    if (!check.ok) return undefined;
    try {
      const { response } = await getFollowing(
        check.url,
        "image/png,image/jpeg,image/gif,image/webp",
        options.maxImageBytes ?? LINK_PREVIEW_MAX_IMAGE_BYTES,
        signal,
        assertCurrent,
      );
      const type = sniffPreviewImage(response.headers["content-type"], response.body);
      return type ? `data:${type};base64,${response.body.toString("base64")}` : undefined;
    } catch {
      return undefined;
    }
  };

  const load = async (
    url: URL,
    abort: AbortController,
    assertCurrent: (url: URL) => void,
  ): Promise<LinkPreviewResult> => {
    const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? LINK_PREVIEW_TIMEOUT_MS);
    try {
      const { url: finalUrl, response } = await getFollowing(
        url,
        "text/html,application/xhtml+xml",
        options.maxHtmlBytes ?? LINK_PREVIEW_MAX_HTML_BYTES,
        abort.signal,
        assertCurrent,
        (text) => /<\/head\s*>/iu.test(text),
      );
      const type = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (type !== "text/html" && type !== "application/xhtml+xml")
        return { ok: false, reason: "notHtml" };
      const metadata = parsePreviewMetadata(response.body.toString("utf8"));
      if (!metadata.title && !metadata.description) return { ok: false, reason: "empty" };
      const image = metadata.image
        ? await fetchImage(metadata.image, finalUrl, abort.signal, assertCurrent)
        : undefined;
      const card: LinkPreviewCard = {
        url: url.toString(),
        finalUrl: finalUrl.toString(),
        host: finalUrl.hostname,
        ...(metadata.title ? { title: metadata.title } : {}),
        ...(metadata.description ? { description: metadata.description } : {}),
        ...(metadata.siteName ? { siteName: metadata.siteName } : {}),
        ...(image ? { image } : {}),
      };
      return { ok: true, card };
    } catch (error) {
      if (abort.signal.aborted) return { ok: false, reason: "timeout" };
      return { ok: false, reason: error instanceof PreviewError ? error.reason : "network" };
    } finally {
      clearTimeout(timer);
    }
  };

  const remember = (key: string, result: LinkPreviewResult) => {
    cache.delete(key);
    cache.set(key, {
      result,
      expiresAt: now() + (result.ok ? LINK_PREVIEW_CACHE_TTL_MS : LINK_PREVIEW_FAILURE_TTL_MS),
    });
    while (cache.size > LINK_PREVIEW_CACHE_SIZE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  return {
    async fetch(raw) {
      const check = checkLinkPreviewUrl(typeof raw === "string" ? raw : "", options.getPolicy());
      if (!check.ok) return { ok: false, reason: check.reason };
      const key = check.url.toString();
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now()) return cached.result;
      const pending = inFlight.get(key);
      if (pending) return await pending.result;
      const admittedGeneration = generation;
      const abort = new AbortController();
      const assertCurrent = (url: URL) => {
        const current = checkLinkPreviewUrl(url.toString(), options.getPolicy());
        if (!current.ok) throw new PreviewError(current.reason);
        if (admittedGeneration !== generation) throw new PreviewError("notAllowed");
      };
      const run = (async (): Promise<LinkPreviewResult> => {
        await acquire();
        try {
          assertCurrent(check.url);
          const result = await load(check.url, abort, assertCurrent);
          assertCurrent(check.url);
          if (result.ok) assertCurrent(new URL(result.card.finalUrl));
          remember(key, result);
          return result;
        } catch (error) {
          return { ok: false, reason: error instanceof PreviewError ? error.reason : "network" };
        } finally {
          release();
        }
      })();
      const entry = { result: run, abort };
      inFlight.set(key, entry);
      try {
        return await run;
      } finally {
        if (inFlight.get(key) === entry) inFlight.delete(key);
      }
    },
    clearCache() {
      generation += 1;
      cache.clear();
      for (const entry of inFlight.values()) entry.abort.abort();
      inFlight.clear();
    },
  };
}

/** Bound a resolver that does not itself expose cancellation; its late answer is ignored. */
function resolveWithSignal<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}
