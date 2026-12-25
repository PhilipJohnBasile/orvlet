// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Fetch guard for image, audio and video URLs a model or user supplies (specs/media-url-fetch-guard.md, row 2414).
// Every hop, including each redirect target, is validated: http(s) only, no credentials, and the hostname's DNS
// answers must all be public unicast (private, carrier-grade NAT, link-local and zero-network addresses refused).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPublicUnicastAddress } from "../linkPreview/linkPreviewAddress.js";

export type MediaUrlRefusal = "invalid" | "blockedAddress" | "unresolved" | "tooManyRedirects" | "failed";
export type MediaUrlCheck = { ok: true; url: URL; address: string } | { ok: false; reason: MediaUrlRefusal };
export type MediaHostResolver = (hostname: string) => Promise<string[]>;

export const MAX_MEDIA_REDIRECTS = 5;

const defaultResolve: MediaHostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** Validates one hop: scheme, credentials, and every resolved address. Returns the address to connect to. */
export async function checkMediaUrl(raw: string, resolve: MediaHostResolver = defaultResolve): Promise<MediaUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    return { ok: false, reason: "invalid" };
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: false, reason: "unresolved" };
    }
  }
  if (addresses.length === 0) return { ok: false, reason: "unresolved" };
  // One non-public answer refuses the host: a mixed answer is a rebinding signal.
  if (!addresses.every(isPublicUnicastAddress)) return { ok: false, reason: "blockedAddress" };
  return { ok: true, url, address: addresses[0]! };
}

export interface GuardedMediaFetchOptions {
  resolve?: MediaHostResolver;
  /** Optional profile gate checked on the initial URL and every redirect target. */
  isAllowedUrl?: (url: string) => boolean | Promise<boolean>;
  /** Performs one request with redirects disabled (redirect: "manual"). */
  fetchHop: (url: URL, address: string) => Promise<Response>;
  maxRedirects?: number;
}

export type GuardedMediaFetch = { ok: true; response: Response; finalUrl: URL } | { ok: false; reason: MediaUrlRefusal };

/** Follows redirects by hand, re-running the full check on every hop. */
export async function fetchMediaUrlGuarded(raw: string, options: GuardedMediaFetchOptions): Promise<GuardedMediaFetch> {
  const limit = options.maxRedirects ?? MAX_MEDIA_REDIRECTS;
  let current = raw;
  for (let hop = 0; hop <= limit; hop += 1) {
    if (options.isAllowedUrl && !(await options.isAllowedUrl(current))) {
      return { ok: false, reason: "blockedAddress" };
    }
    const checked = await checkMediaUrl(current, options.resolve);
    if (!checked.ok) return checked;
    let response: Response;
    try {
      response = await options.fetchHop(checked.url, checked.address);
    } catch {
      return { ok: false, reason: "failed" };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { ok: false, reason: "failed" };
      try {
        current = new URL(location, checked.url).toString();
      } catch {
        return { ok: false, reason: "invalid" };
      }
      continue;
    }
    return { ok: true, response, finalUrl: checked.url };
  }
  return { ok: false, reason: "tooManyRedirects" };
}
