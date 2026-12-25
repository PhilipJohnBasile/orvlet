// Per-session prompt cache keys for local runtimes that accept one
// (specs/provider-neutral-models.md "Prompt cache keys").

import { createHash } from "node:crypto";

type ProviderFetch = typeof globalThis.fetch;

/** How a provider's runtime accepts a key; declared by the provider's builtin template. */
export type PromptCacheKeyMode = "prompt_cache_key" | "mtplx-session-header" | "llama-cpp-slot";

export const MTPLX_SESSION_HEADER = "x-mtplx-session-id";

/**
 * Requests of these purposes share the conversation's prefix, so they use the session's own key.
 * Every other purpose (titles, goal verification, memory extraction, commit messages) gets a key of
 * its own, so its unrelated prompt never takes the conversation's slot or cache entry.
 */
const CONVERSATION_OPERATIONS: ReadonlySet<string> = new Set(["agent_step", "context_compaction"]);

/**
 * The key for a request: `orvlet-` and 32 hexadecimal characters of a SHA-256 over the session id
 * (and the purpose when it is not the conversation). The session id itself is never sent.
 */
export function derivePromptCacheKey(
  scope: string | undefined,
  operation?: string,
): string | undefined {
  const session = scope?.trim();
  if (!session) return undefined;
  const material =
    operation === undefined || CONVERSATION_OPERATIONS.has(operation)
      ? session
      : `${session}\u0000${operation}`;
  return `orvlet-${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
}

/**
 * The family key of parallel subagents of one task and one agent type
 * (specs/subagent-prompt-cache-sharing.md): derived like a session key from the family scope, and
 * only for requests that share the conversation's prefix.
 */
export function deriveFamilyPromptCacheKey(
  familyScope: string | undefined,
  operation?: string,
): string | undefined {
  if (operation !== undefined && !CONVERSATION_OPERATIONS.has(operation)) return undefined;
  return derivePromptCacheKey(familyScope);
}

/**
 * The key a request carries: the family key only where the key names a cache partition
 * (`prompt_cache_key`); slots and session affinity keep the session key, so parallel siblings never
 * wait for one another.
 */
export function selectPromptCacheKey(
  mode: PromptCacheKeyMode | undefined,
  sessionKey: string | undefined,
  familyKey: string | undefined,
): string | undefined {
  return mode === "prompt_cache_key" && familyKey ? familyKey : sessionKey;
}

/** llama.cpp's slot number for a key; the server wraps it to its slot count. */
export function llamaCppSlotForKey(key: string): number {
  const hex = key.startsWith("orvlet-") ? key.slice("orvlet-".length) : key;
  return Number.parseInt(hex.slice(0, 8), 16) % 0x7fff_ffff;
}

/** Adds the key to a request body or its headers as the provider's runtime expects it. */
export function createPromptCacheKeyFetch(input: {
  readonly fetch: ProviderFetch;
  readonly mode: PromptCacheKeyMode;
  readonly key: string;
}): ProviderFetch {
  return async (request, init) => {
    if (input.mode === "mtplx-session-header") {
      const headers = new Headers(
        init?.headers ?? (request instanceof Request ? request.headers : undefined),
      );
      headers.set(MTPLX_SESSION_HEADER, input.key);
      if (request instanceof Request) {
        return input.fetch(new Request(request, { ...init, headers }));
      }
      return input.fetch(request, { ...init, headers });
    }
    const bodyText = await readJsonBodyText(request, init);
    if (bodyText === undefined) return input.fetch(request, init);
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return input.fetch(request, init);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return input.fetch(request, init);
    }
    const patched = patchBody(body as Record<string, unknown>, input.mode, input.key);
    const patchedBody = JSON.stringify(patched);
    if (request instanceof Request) {
      return input.fetch(new Request(request, { ...init, body: patchedBody }));
    }
    return input.fetch(request, { ...init, body: patchedBody });
  };
}

function patchBody(
  body: Record<string, unknown>,
  mode: Exclude<PromptCacheKeyMode, "mtplx-session-header">,
  key: string,
): Record<string, unknown> {
  if (mode === "prompt_cache_key") {
    // A key the request already carries (from a user option map) wins.
    return "prompt_cache_key" in body ? body : { ...body, prompt_cache_key: key };
  }
  return {
    ...body,
    ...("id_slot" in body ? {} : { id_slot: llamaCppSlotForKey(key) }),
    ...("cache_prompt" in body ? {} : { cache_prompt: true }),
  };
}

async function readJsonBodyText(
  request: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body !== undefined && init.body !== null) return undefined;
  if (request instanceof Request && request.body !== null) return request.clone().text();
  return undefined;
}
