// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Building blocks of scripts/release-verify-public.mjs (specs/release-distribution.md, "Anonymous
// post-publish verification"): input parsers, the anonymous GET client with hand-checked redirects,
// and the per-asset and website checks. It imports nothing from the app; the caller passes the app's
// `isAllowedReleaseUrl`. Read-only and never retries.
import { createHash } from "node:crypto";

export const USER_AGENT = "orvlet-release-verify-public/1";
/** Hosts a GitHub `latest/download` or `releases/download` URL redirects to (https, default port). */
export const GITHUB_RELEASE_HOSTS = Object.freeze(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
/** Top-level domains on the browsers' HSTS preload list as a whole. */
export const HSTS_PRELOADED_TLDS = Object.freeze(["app", "dev", "page"]);
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RANGE_WINDOW_BYTES = 64 * 1024;
const WEBSITE_MAX_BYTES = 4 * 1024 * 1024;
const ONE_YEAR_SECONDS = 31_536_000;

export class UsageError extends Error {}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function isLoopbackHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function hostOf(value) {
  try {
    return new URL(value).host;
  } catch {
    return "an invalid address";
  }
}

/** The decoded last path segment of a URL (the published file name). */
export function lastSegment(value) {
  try {
    return decodeURIComponent(new URL(value).pathname.split("/").pop() ?? "");
  } catch {
    return "";
  }
}

/** `https://host[:port]=http://127.0.0.1:<port>` pairs, for local fixture runs only. */
export function parseOriginMap(entries) {
  const map = new Map();
  for (const entry of entries ?? []) {
    const at = entry.indexOf("=");
    if (at <= 0) throw new UsageError(`--map-origin needs <https://host>=<http://127.0.0.1:port>, got ${entry}`);
    const fromText = entry.slice(0, at);
    const toText = entry.slice(at + 1);
    let from;
    let to;
    try {
      from = new URL(fromText);
      to = new URL(toText);
    } catch {
      throw new UsageError(`--map-origin has an invalid URL: ${entry}`);
    }
    if (from.protocol !== "https:" || from.origin !== fromText.replace(/\/$/, "")) {
      throw new UsageError(`--map-origin source must be an https origin with no path, got ${fromText}`);
    }
    if (to.protocol !== "http:" || !isLoopbackHostname(to.hostname) || to.origin !== toText.replace(/\/$/, "")) {
      throw new UsageError(`--map-origin target must be a loopback http origin on this Mac, got ${toText}`);
    }
    map.set(from.origin, to.origin);
  }
  return map;
}

/** Lower-case header names of the `/*` block of a `_headers` file (Netlify/Cloudflare Pages style). */
export function parseHeadersFile(text) {
  const names = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      inBlock = line.trim() === "/*";
      continue;
    }
    const match = inBlock ? /^\s+([A-Za-z0-9-]+)\s*:/.exec(line) : null;
    if (match) names.push(match[1].toLowerCase());
  }
  return names;
}

/** `<sha256>  <name>` lines; refuses malformed lines, duplicates and path-like names. */
export function parseSha256Sums(text) {
  const entries = new Map();
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS line ${index + 1} is not "<sha256>  <file>"`);
    const name = match[2];
    if (name.includes("/") || name.includes("\\") || name === "." || name === ".." || name.startsWith("-")) {
      throw new Error(`SHA256SUMS line ${index + 1} names an unsafe file: ${name}`);
    }
    if (entries.has(name)) throw new Error(`SHA256SUMS lists ${name} twice`);
    entries.set(name, match[1]);
  }
  if (!entries.size) throw new Error("SHA256SUMS is empty");
  return entries;
}

/** The middle window a range check asks for, as inclusive byte offsets [start, end]. */
export function rangeWindow(size) {
  if (size <= 1) return { start: 0, end: 0 };
  const start = Math.floor(size / 2);
  return { start, end: Math.min(size - 1, start + RANGE_WINDOW_BYTES - 1) };
}

/**
 * Anonymous GET client. Each request sends only User-Agent, Accept-Encoding: identity and, for
 * range checks, Range; redirects are followed by hand (at most 5, never https → http) and only to
 * the starting host, GitHub's release hosts or `trustHosts`. With an origin map every request must
 * end on this Mac. Each request is appended to `requests`.
 */
export function createAnonymousClient({ fetchImpl, originMap, trustHosts, signal, isAllowedReleaseUrl, requests }) {
  const headerNames = new Set();
  let reachedThisMac = false;

  function physicalUrl(logical) {
    const url = new URL(logical);
    const target = originMap.get(url.origin);
    if (target) {
      reachedThisMac = true;
      return `${target}${url.pathname}${url.search}`;
    }
    if (isLoopbackHostname(url.hostname)) {
      reachedThisMac = true;
      return logical;
    }
    if (originMap.size) throw new Error(`local-fixture run: ${url.origin} is not mapped to this Mac, so it was not requested`);
    return logical;
  }

  function trustedRedirect(start, from, to, website) {
    if (!isAllowedReleaseUrl(to)) return false;
    const toUrl = new URL(to);
    if (new URL(from).protocol === "https:" && toUrl.protocol !== "https:") return false;
    const startUrl = new URL(start);
    if (website) {
      const bare = (host) => host.replace(/^www\./, "");
      return toUrl.protocol === "https:" && bare(toUrl.hostname) === bare(startUrl.hostname);
    }
    if (toUrl.host === startUrl.host) return true;
    if (toUrl.protocol === "https:" && toUrl.port === "" && GITHUB_RELEASE_HOSTS.includes(toUrl.hostname)) return true;
    return trustHosts.includes(toUrl.host);
  }

  /** One GET with checked redirects: `{ response, finalUrl }` (the logical final URL). */
  async function get(url, { purpose, range, website = false } = {}) {
    const headers = { "user-agent": USER_AGENT, "accept-encoding": "identity", ...(range ? { range } : {}) };
    for (const name of Object.keys(headers)) headerNames.add(name);
    const record = { purpose, url, ...(range ? { range } : {}), headerNames: Object.keys(headers), hops: [], status: null };
    requests.push(record);
    let current = url;
    try {
      for (let hop = 0; ; hop += 1) {
        const response = await fetchImpl(physicalUrl(current), { method: "GET", headers, redirect: "manual", credentials: "omit", signal });
        record.hops.push({ url: current, status: response.status });
        if (response.type === "opaqueredirect") throw new Error("the server redirected and the address could not be checked");
        if (!REDIRECT_STATUSES.has(response.status)) {
          record.status = response.status;
          record.finalUrl = current;
          return { response, finalUrl: current };
        }
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location) throw new Error(`HTTP ${response.status} without a Location header`);
        if (hop >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
        let next;
        try {
          next = new URL(location, current).toString();
        } catch {
          throw new Error("a redirect to an invalid address");
        }
        if (!trustedRedirect(url, current, next, website)) {
          record.refusedRedirect = next;
          throw new Error(`redirect to an untrusted address (${hostOf(next)}) was refused and not requested`);
        }
        current = next;
      }
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async function readLimited(response, limit) {
    if (!response.body) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`the response is larger than ${limit} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  /** GET that must answer 200; returns the body (at most `limit` bytes). */
  async function fetchSmall(url, purpose, limit) {
    const { response, finalUrl } = await get(url, { purpose });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${purpose} answered HTTP ${response.status}`);
    }
    return { bytes: await readLimited(response, limit), finalUrl, response };
  }

  return { get, readLimited, fetchSmall, headerNames, reachedThisMac: () => reachedThisMac };
}

/** Full download (200, size, SHA-256 against the signed feed and SHA256SUMS), then one Range check. */
export async function checkAsset(client, asset, sums, fail) {
  const name = lastSegment(asset.url);
  const entry = { name, kind: asset.kind, platform: asset.platform, url: asset.url, signedSize: asset.size, signedSha256: asset.sha256 };
  const window = rangeWindow(asset.size);
  let windowBytes;
  try {
    const { response, finalUrl } = await client.get(asset.url, { purpose: `asset ${name}` });
    Object.assign(entry, {
      status: response.status,
      finalHost: hostOf(finalUrl),
      contentLength: response.headers.get("content-length"),
      contentEncoding: response.headers.get("content-encoding"),
      acceptRanges: response.headers.get("accept-ranges"),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`answered HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    let received = 0;
    const windowParts = [];
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const begin = received;
      received += value.byteLength;
      if (received > asset.size) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`the download is larger than the signed size ${asset.size}`);
      }
      hash.update(value);
      const from = Math.max(window.start, begin);
      const to = Math.min(window.end + 1, received);
      if (from < to) windowParts.push(Buffer.from(value.subarray(from - begin, to - begin)));
    }
    windowBytes = Buffer.concat(windowParts);
    Object.assign(entry, { size: received, sha256: hash.digest("hex") });
    entry.matchesSignedSize = received === asset.size;
    entry.matchesFeed = entry.sha256 === asset.sha256;
    entry.matchesSums = sums ? sums.get(name) === entry.sha256 : false;
    if (!entry.matchesSignedSize) fail(`asset ${name}: ${received} bytes, the signed feed says ${asset.size}`);
    if (entry.contentLength !== null && !entry.contentEncoding && Number(entry.contentLength) !== asset.size) {
      fail(`asset ${name}: Content-Length ${entry.contentLength} differs from the signed size ${asset.size}`);
    }
    if (!entry.matchesFeed) fail(`asset ${name}: SHA-256 ${entry.sha256} does not match the signed feed`);
    if (sums && !sums.has(name)) fail(`asset ${name}: not listed in SHA256SUMS`);
    else if (sums && !entry.matchesSums) fail(`asset ${name}: SHA-256 does not match SHA256SUMS`);
  } catch (error) {
    fail(`asset ${name}: ${error.message}`);
    return entry;
  }
  // Resumable delivery: a middle window must come back as 206 with exactly those bytes.
  const range = { requested: `bytes=${window.start}-${window.end}` };
  entry.range = range;
  try {
    const { response } = await client.get(asset.url, { purpose: `asset ${name} range`, range: range.requested });
    range.status = response.status;
    range.contentRange = response.headers.get("content-range");
    range.acceptRanges = response.headers.get("accept-ranges");
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`a Range request answered HTTP ${response.status}, not 206: the host does not offer resumable downloads`);
    }
    const expected = window.end - window.start + 1;
    const body = await client.readLimited(response, expected);
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range.contentRange ?? "");
    if (!match || Number(match[1]) !== window.start || Number(match[2]) !== window.end || (match[3] !== "*" && Number(match[3]) !== asset.size)) {
      throw new Error(`a Range request answered Content-Range ${JSON.stringify(range.contentRange)}, expected bytes ${window.start}-${window.end}/${asset.size}`);
    }
    range.bytesMatch = body.length === expected && body.equals(windowBytes);
    if (!range.bytesMatch) throw new Error("the 206 bytes differ from the same bytes of the verified download");
    range.acceptRangesAdvertised = [entry.acceptRanges, range.acceptRanges].some((value) => /\bbytes\b/i.test(value ?? ""));
    if (!range.acceptRangesAdvertised) throw new Error("neither the full nor the partial response sends Accept-Ranges: bytes");
  } catch (error) {
    fail(`asset ${name}: ${error.message}`);
  }
  return entry;
}

/** HTTPS 200, HSTS (header of a year or more, or a preloaded TLD), and the `_headers` security headers. */
export async function checkWebsite(client, url, { expectedHeaders, requireHeaders, fail, warn }) {
  const site = { url, expectedHeaders };
  try {
    const { response, finalUrl } = await client.get(url, { purpose: "website", website: true });
    Object.assign(site, { status: response.status, finalUrl, https: new URL(finalUrl).protocol === "https:", contentType: response.headers.get("content-type") });
    await client.readLimited(response, WEBSITE_MAX_BYTES).catch((error) => warn(`website: ${error.message}`));
    if (response.status !== 200) fail(`website: answered HTTP ${response.status}`);
    if (!site.https) fail("website: the final address is not https");
    const header = response.headers.get("strict-transport-security");
    const maxAge = Number(/max-age=(\d+)/i.exec(header ?? "")?.[1] ?? "NaN");
    const tld = new URL(finalUrl).hostname.split(".").pop()?.toLowerCase() ?? "";
    const headerOk = Number.isFinite(maxAge) && maxAge >= ONE_YEAR_SECONDS;
    const preloadedTld = HSTS_PRELOADED_TLDS.includes(tld);
    site.hsts = { header, headerOk, preloadedTld, source: headerOk ? "header" : preloadedTld ? "preloaded-tld" : null };
    if (!site.hsts.source) fail("website: no Strict-Transport-Security header of at least one year and not under an HSTS-preloaded top-level domain");
    site.headersPresent = expectedHeaders.filter((name) => response.headers.has(name));
    site.headersMissing = expectedHeaders.filter((name) => !response.headers.has(name));
    if (site.headersMissing.length) {
      const message = `website: headers declared in website/public/_headers are not served: ${site.headersMissing.join(", ")}`;
      if (requireHeaders) fail(message);
      else warn(`${message} (GitHub Pages does not apply _headers)`);
    }
  } catch (error) {
    fail(`website: ${error.message}`);
  }
  return site;
}
