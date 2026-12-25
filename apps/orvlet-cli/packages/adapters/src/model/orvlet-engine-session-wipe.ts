// Session wipe for the built-in Orvlet Engine (specs/orvlet-engine-cache-and-reasoning.md, "Session
// wipe"; specs/temporary-chat.md). While a temporary session talks to the engine, this module
// remembers, in process memory only, which loopback endpoint, bearer and prompt-cache keys its
// requests used, until the session closes. When a temporary chat is discarded the runtime asks the
// engine, once per key, all at once and without retries, to drop and zero-overwrite its caches. Nothing here is persisted or logged, and the keys and
// bearer never leave the loopback request that the model request itself already made.
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import { forgetEngineWarmSource } from "./provider-cache-controls-row-1500.js";
import { derivePromptCacheKey } from "./prompt-cache-key.js";

type ProviderFetch = typeof globalThis.fetch;

const MAX_OWNERS = 512;
const MAX_ORIGINS_PER_OWNER = 8;
const MAX_KEYS_PER_ORIGIN = 64;
const WIPE_TIMEOUT_MS = 5_000;
const PROMPT_CACHE_KEY = /^orvlet-[0-9a-f]{32}$/u;

interface EngineTarget {
  authorization: string | undefined;
  keys: Set<string>;
}

/** Owner session -> engine origin -> bearer and keys. Process memory only. */
const registry = new Map<string, Map<string, EngineTarget>>();

/** `<session>` or `<session>#<generation>` (the cache scope) -> the session id. */
function sessionOf(scope: string): string {
  return scope.replace(/#\d+$/u, "");
}

/**
 * The session whose end should drop a request's key. A key shared by parallel subagents of one task
 * (their family key) belongs to the parent, whose scope is the first segment of the family scope.
 */
function ownerOf(input: { scope: string | undefined; familyScope: string | undefined; key: string }): string | undefined {
  const { scope, familyScope, key } = input;
  if (familyScope) {
    if (key === derivePromptCacheKey(familyScope)) {
      const parent = familyScope.split("\u0000")[0]?.trim();
      if (parent) return sessionOf(parent);
    }
  }
  const owner = scope?.trim();
  return owner ? sessionOf(owner) : undefined;
}

function headerValue(request: RequestInfo | URL, init: RequestInit | undefined, name: string): string | undefined {
  const source = init?.headers ?? (request instanceof Request ? request.headers : undefined);
  if (!source) return undefined;
  try {
    return new Headers(source as HeadersInit).get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remembers that `scope`'s request used `body.prompt_cache_key` at the engine endpoint it reached.
 * Ignores anything that is not a built-in engine loopback endpoint, a derived `orvlet-` key, or a session.
 */
export function recordOrvletEngineSessionRequest(input: {
  readonly scope: string | undefined;
  readonly familyScope?: string | undefined;
  readonly request: RequestInfo | URL;
  readonly init: RequestInit | undefined;
  readonly body: Record<string, unknown>;
  /** Only a temporary (ephemeral) session's requests are remembered. */
  readonly temporary: boolean;
}): void {
  if (!input.temporary) return;
  const key = input.body.prompt_cache_key;
  if (typeof key !== "string" || !PROMPT_CACHE_KEY.test(key)) return;
  const owner = ownerOf({ scope: input.scope, familyScope: input.familyScope, key });
  if (!owner) return;
  // The endpoint the request actually reached: the engine follows the running process's loopback
  // port, so the configured base URL can be the placeholder.
  let origin: string;
  try {
    const target = input.request;
    const url = new URL(typeof target === "string" ? target : target instanceof URL ? target.href : target.url);
    if (!isOrvletEngineBaseUrl(`${url.origin}/v1`)) return;
    origin = url.origin;
  } catch {
    return;
  }
  let targets = registry.get(owner);
  if (!targets) {
    if (registry.size >= MAX_OWNERS) registry.delete(registry.keys().next().value as string);
    targets = new Map();
    registry.set(owner, targets);
  }
  let target = targets.get(origin);
  if (!target) {
    if (targets.size >= MAX_ORIGINS_PER_OWNER) targets.delete(targets.keys().next().value as string);
    target = { authorization: undefined, keys: new Set() };
    targets.set(origin, target);
  }
  target.authorization = headerValue(input.request, input.init, "authorization") ?? target.authorization;
  if (!target.keys.has(key) && target.keys.size >= MAX_KEYS_PER_ORIGIN) {
    target.keys.delete(target.keys.values().next().value as string);
  }
  target.keys.add(key);
}

export interface OrvletEngineWipeSummary {
  /** Sessions that had at least one remembered engine request. */
  readonly sessions: number;
  /** Wipe requests sent (one per remembered key). */
  readonly requests: number;
  /** Requests the engine answered with a complete wipe. */
  readonly completed: number;
  /** Requests that failed to reach the engine or reported an incomplete wipe. */
  readonly failed: number;
  readonly keptEntriesDropped: number;
  readonly diskFiles: number;
  readonly diskBytes: number;
  readonly diskVerifiedZero: number;
  readonly diskFailed: number;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Drops what was remembered for these sessions (a session closed); nothing is sent. */
export function forgetOrvletEngineSessions(sessionIds: Iterable<string>): void {
  for (const raw of sessionIds) {
    registry.delete(sessionOf(raw.trim()));
    forgetEngineWarmSource(raw.trim());
  }
}

/**
 * Asks the engine to wipe every cache the given sessions used, then forgets them. All requests run
 * at once, one attempt each, no retry; each is abandoned at `timeoutMs`. A failure or an abandoned
 * request is counted, never thrown, and the session still ends.
 */
export async function wipeOrvletEngineSessionCaches(
  sessionIds: Iterable<string>,
  options: { readonly fetch?: ProviderFetch; readonly timeoutMs?: number } = {},
): Promise<OrvletEngineWipeSummary> {
  const send = options.fetch ?? globalThis.fetch;
  const summary = {
    sessions: 0,
    requests: 0,
    completed: 0,
    failed: 0,
    keptEntriesDropped: 0,
    diskFiles: 0,
    diskBytes: 0,
    diskVerifiedZero: 0,
    diskFailed: 0,
  };
  const jobs: Array<{ origin: string; authorization: string | undefined; key: string }> = [];
  for (const raw of new Set(sessionIds)) {
    const owner = sessionOf(raw.trim());
    // The kept warm source holds the same bearer and the chat's last prompt (specs/provider-cache-controls.md).
    forgetEngineWarmSource(raw.trim());
    const targets = registry.get(owner);
    if (!targets) continue;
    // Forget first: the remembered bearer must not outlive the session even if a wipe hangs.
    registry.delete(owner);
    summary.sessions += 1;
    for (const [origin, target] of targets) {
      for (const key of target.keys) jobs.push({ origin, authorization: target.authorization, key });
    }
  }
  summary.requests = jobs.length;
  const timeoutMs = options.timeoutMs ?? WIPE_TIMEOUT_MS;
  await Promise.all(
    jobs.map(async (job) => {
      try {
        const response = await send(`${job.origin}/orvlet/cache/wipe`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(job.authorization ? { Authorization: job.authorization } : {}),
          },
          body: JSON.stringify({ prompt_cache_key: job.key }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
        const reply = (await response.json().catch(() => undefined)) as
          | { memory?: Record<string, unknown>; disk?: Record<string, unknown> }
          | undefined;
        summary.keptEntriesDropped += count(reply?.memory?.kept_entries_dropped);
        summary.diskFiles += count(reply?.disk?.files);
        summary.diskBytes += count(reply?.disk?.bytes);
        summary.diskVerifiedZero += count(reply?.disk?.verified_zero);
        summary.diskFailed += count(reply?.disk?.failed);
        if (response.ok) summary.completed += 1;
        else summary.failed += 1;
      } catch {
        summary.failed += 1;
      }
    }),
  );
  return summary;
}

/** Test seam: how many sessions currently have a remembered engine endpoint. */
export function rememberedOrvletEngineSessionCount(): number {
  return registry.size;
}

/** Test seam: forget everything. */
export function forgetAllOrvletEngineSessions(): void {
  registry.clear();
}
