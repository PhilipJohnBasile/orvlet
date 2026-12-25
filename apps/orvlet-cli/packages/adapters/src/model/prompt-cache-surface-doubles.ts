// Test-only cache surface declarations for loopback provider doubles (specs/provider-cache-controls.md,
// "Test-only cache surface doubles"; ledger row 1646). An isolated test run can let a loopback double
// stand in for the Anthropic or Orvlet Engine cache surface, so the idle compaction and the resume
// warning (specs/prompt-cache-idle.md) can be exercised end to end without a real provider key.
// Accepted only under an isolated home and only for loopback `http:` origins: a public host, and so
// every provider host a shipped app talks to, can never be declared.

import { homedir, userInfo } from "node:os";
import { resolve } from "node:path";
import type { ProviderCacheSurface } from "@orvlet/shared/provider-cache-controls";

export const PROMPT_CACHE_SURFACE_DOUBLES_ENV = "ORVLET_TEST_PROMPT_CACHE_SURFACES";
export type DeclarableCacheSurface = Extract<ProviderCacheSurface, "anthropic" | "orvlet-engine">;

const DECLARABLE: ReadonlySet<string> = new Set<DeclarableCacheSurface>(["anthropic", "orvlet-engine"]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);
const MAX_ENTRIES = 8;

/** Whether the process runs under a home other than the operating-system account's own home. */
export function runsUnderIsolatedHome(processHome: string, accountHome: string | undefined): boolean {
  if (!processHome || !accountHome) return false;
  return resolve(processHome) !== resolve(accountHome);
}

/**
 * The declarations of `ORVLET_TEST_PROMPT_CACHE_SURFACES` (`<surface>@<origin>`, comma-separated),
 * by origin. Empty unless the process runs under an isolated home; invalid entries are ignored.
 */
export function parsePromptCacheSurfaceDoubles(
  raw: string | undefined,
  homes: { processHome: string; accountHome: string | undefined },
): ReadonlyMap<string, DeclarableCacheSurface> {
  const declared = new Map<string, DeclarableCacheSurface>();
  if (!raw?.trim() || !runsUnderIsolatedHome(homes.processHome, homes.accountHome)) return declared;
  for (const entry of raw.split(",").slice(0, MAX_ENTRIES)) {
    const at = entry.indexOf("@");
    if (at <= 0) continue;
    const surface = entry.slice(0, at).trim();
    if (!DECLARABLE.has(surface)) continue;
    let url: URL;
    try {
      url = new URL(entry.slice(at + 1).trim());
    } catch {
      continue;
    }
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || !url.port) continue;
    declared.set(url.origin, surface as DeclarableCacheSurface);
  }
  return declared;
}

function accountHomeDirectory(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    // No passwd entry (some containers): the home cannot be shown to be isolated.
    return undefined;
  }
}

let cached: { raw: string | undefined; processHome: string; declared: ReadonlyMap<string, DeclarableCacheSurface> } | undefined;

/** The surface a test double declared for this origin in this process's environment, if any. */
export function declaredTestCacheSurface(origin: string): DeclarableCacheSurface | undefined {
  const raw = process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
  if (!raw) return undefined;
  const processHome = homedir();
  if (cached?.raw !== raw || cached.processHome !== processHome) {
    cached = { raw, processHome, declared: parsePromptCacheSurfaceDoubles(raw, { processHome, accountHome: accountHomeDirectory() }) };
  }
  return cached.declared.get(origin);
}
