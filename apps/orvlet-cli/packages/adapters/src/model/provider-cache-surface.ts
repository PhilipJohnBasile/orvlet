// The cache surface of one physical request (specs/provider-cache-controls.md, "Cache surfaces"),
// derived only from the URL and provider of the request actually sent, never from the format alone.

import type { ProviderCacheSurface } from "@orvlet/shared/provider-cache-controls";
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import { declaredTestCacheSurface } from "./prompt-cache-surface-doubles.js";

/** The cache surface of one physical request, from its URL and provider only (never the format alone). */
export function providerCacheSurface(providerId: string, rawUrl: string): ProviderCacheSurface {
  return classifyCacheSurface(providerId, rawUrl).surface;
}

/** The surface and whether it came from a test-only declaration of a loopback double. */
export function classifyCacheSurface(providerId: string, rawUrl: string): { surface: ProviderCacheSurface; testDouble?: true } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { surface: "other" };
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:" && host === "api.openai.com" && /\/(responses|chat\/completions)$/u.test(url.pathname)) {
    return { surface: "openai" };
  }
  if (url.protocol === "https:" && host === "api.anthropic.com" && url.pathname.endsWith("/messages")) return { surface: "anthropic" };
  if (providerId === "orvlet-engine" && url.pathname.startsWith("/v1/") && isOrvletEngineBaseUrl(`${url.origin}/v1`)) {
    return { surface: "orvlet-engine" };
  }
  // A loopback provider double of an isolated test run (specs/provider-cache-controls.md, "Test-only
  // cache surface doubles"), with the same path rule as the real surface.
  const declared = declaredTestCacheSurface(url.origin);
  if (declared === "anthropic" && url.pathname.endsWith("/messages")) return { surface: "anthropic", testDouble: true };
  if (declared === "orvlet-engine" && url.pathname.startsWith("/v1/")) return { surface: "orvlet-engine", testDouble: true };
  return { surface: "other" };
}
