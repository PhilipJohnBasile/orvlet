import { createHash } from "node:crypto";

export const PROMPT_CACHE_MISS_CAUSE = {
  modelChanged: "model_changed",
  systemOrToolsChanged: "system_or_tools_changed",
  likelyExpired: "likely_expired",
  other: "other",
} as const;

import type { PromptCacheMissCause } from "@orvlet/contracts";
export type { PromptCacheMissCause } from "@orvlet/contracts";

export interface PromptCacheObservationInput {
  sessionId?: string;
  querySource?: string;
  providerId: string;
  providerKind?: string;
  /** The serving endpoint; only the vendor's own API host makes an expiry claim possible. */
  providerBaseUrl?: string;
  modelId: string;
  startedAt: number;
  messages: readonly unknown[];
  tools?: readonly unknown[];
  comparable?: boolean;
  /** Longest prompt-cache TTL this request asked for with Anthropic `cache_control` marks. */
  requestedCacheTtlMs?: number;
  usage: {
    inputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

/** Only declared provider-facing SDK fields; local execution/approval callbacks never form a prefix. */
export function providerPromptCacheProjection(options: {
  messages?: readonly unknown[];
  system?: unknown;
  tools?: Record<string, unknown>;
}): Pick<PromptCacheObservationInput, "messages" | "tools" | "comparable" | "requestedCacheTtlMs"> {
  const messages = options.messages ?? [];
  const requestedCacheTtlMs = requestedAnthropicCacheTtlMs(messages, Object.values(options.tools ?? {}));
  if (messages.length > 65_536 || Object.keys(options.tools ?? {}).length > 65_536)
    return { messages: [], tools: [], comparable: false };
  const projected = messages.map((message) => {
    if (!message || typeof message !== "object") return message;
    const entry = message as Record<string, unknown>;
    return { role: entry.role, content: entry.content, providerOptions: entry.providerOptions };
  });
  if (options.system !== undefined) projected.unshift({ role: "system", content: options.system });
  let comparable = true;
  const tools = Object.entries(options.tools ?? {}).map(([name, value]) => {
    if (!value || typeof value !== "object") { comparable = false; return undefined; }
    const tool = value as Record<string, unknown>;
    const schema = tool.inputSchema && typeof tool.inputSchema === "object"
      ? (tool.inputSchema as Record<string, unknown>).jsonSchema : tool.inputSchema;
    if (tool.type !== "provider-defined" && (schema === undefined || schema === null)) comparable = false;
    return { name, type: tool.type ?? "function", description: tool.description, jsonSchema: schema,
      id: tool.id, args: tool.args, strict: tool.strict, providerOptions: tool.providerOptions };
  });
  return { messages: projected, tools, comparable,
    ...(requestedCacheTtlMs === undefined ? {} : { requestedCacheTtlMs }) };
}

const ANTHROPIC_DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
const ANTHROPIC_LONG_CACHE_TTL_MS = 60 * 60 * 1_000;
const MAX_CACHE_MARK_SCAN = 4_096;

/** The longest TTL among submitted Anthropic `cache_control` marks (default five minutes). */
function requestedAnthropicCacheTtlMs(messages: readonly unknown[], tools: readonly unknown[]): number | undefined {
  let longest: number | undefined;
  let scanned = 0;
  const visit = (holder: unknown) => {
    if (++scanned > MAX_CACHE_MARK_SCAN || !holder || typeof holder !== "object") return;
    const anthropic = (holder as { providerOptions?: { anthropic?: { cacheControl?: unknown } } }).providerOptions?.anthropic;
    const mark = anthropic?.cacheControl as { type?: unknown; ttl?: unknown } | undefined;
    if (!mark || mark.type !== "ephemeral") return;
    const ttl = mark.ttl === "1h" ? ANTHROPIC_LONG_CACHE_TTL_MS : ANTHROPIC_DEFAULT_CACHE_TTL_MS;
    longest = Math.max(longest ?? 0, ttl);
  };
  for (const message of messages) {
    visit(message);
    const content = message && typeof message === "object" ? (message as { content?: unknown }).content : undefined;
    if (Array.isArray(content)) for (const part of content) visit(part);
  }
  for (const tool of tools) visit(tool);
  return longest;
}

/** The cache vendor, known only from the vendor's own API host, never from the wire format alone. */
export function promptCacheVendor(providerKind: string | undefined, baseUrl: string | undefined): "anthropic" | "openai" | undefined {
  if (!baseUrl) return undefined;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  if (providerKind === "anthropic" && host === "api.anthropic.com") return "anthropic";
  if (providerKind === "openai" && host === "api.openai.com") return "openai";
  return undefined;
}

interface PreviousPromptCacheObservation {
  providerId: string;
  modelId: string;
  startedAt: number;
  hadCacheActivity: boolean;
  promptAndToolsDigest?: string;
  inputTokens?: number;
  cacheActivityAt?: number;
  requestedCacheTtlMs?: number;
}

const MAX_SESSIONS = 2_048;
const MIN_REUSE_RATIO = 0.9;
const OPENAI_MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1_000;
export class PromptCacheUsageObserver {
  private readonly previousBySession = new Map<string, PreviousPromptCacheObservation>();
  observe(input: PromptCacheObservationInput): PromptCacheMissCause | undefined {
    return observePromptCacheUsage(input, this.previousBySession);
  }
}

/**
 * Attributes a provider-reported cache miss using only request metadata held in memory. Prompt text
 * is digested for comparison and is never returned, logged, or persisted.
 */
function observePromptCacheUsage(
  input: PromptCacheObservationInput,
  previousBySession: Map<string, PreviousPromptCacheObservation>,
): PromptCacheMissCause | undefined {
  const sessionId = input.sessionId?.trim();
  if (!sessionId || sessionId.length > 512 || input.providerId.length > 512 || input.modelId.length > 512 || input.querySource !== "main_turn" || !Number.isFinite(input.startedAt)) {
    return undefined;
  }

  const previous = previousBySession.get(sessionId);
  const inputTokens = tokenCount(input.usage.inputTokens);
  const cacheReadTokens = tokenCount(input.usage.cacheReadTokens);
  const cacheWriteTokens = tokenCount(input.usage.cacheWriteTokens);
  // Unknown counts and older settlements cannot erase a comparable completed baseline.
  if (inputTokens === undefined || inputTokens <= 0 || cacheReadTokens === undefined ||
      (previous !== undefined && input.startedAt <= previous.startedAt)) return undefined;
  const promptAndToolsDigest = input.comparable === false ? undefined : digestPromptAndTools(input.messages, input.tools ?? []);
  const hasCacheActivity = (cacheReadTokens ?? 0) > 0 || (cacheWriteTokens ?? 0) > 0;
  const cacheMiss =
    previous !== undefined &&
    (previous.hadCacheActivity || hasCacheActivity) &&
    previous.inputTokens !== undefined &&
    previous.inputTokens > 0 &&
    inputTokens !== undefined &&
    inputTokens > 0 &&
    cacheReadTokens !== undefined &&
    cacheReadTokens < previous.inputTokens * MIN_REUSE_RATIO;

  let cause: PromptCacheMissCause | undefined;
  if (cacheMiss && previous) {
    if (previous.providerId !== input.providerId || previous.modelId !== input.modelId) {
      cause = PROMPT_CACHE_MISS_CAUSE.modelChanged;
    } else if (
      previous.promptAndToolsDigest !== undefined &&
      promptAndToolsDigest !== undefined &&
      previous.promptAndToolsDigest !== promptAndToolsDigest
    ) {
      cause = PROMPT_CACHE_MISS_CAUSE.systemOrToolsChanged;
    } else if (
      previous.promptAndToolsDigest !== undefined &&
      previous.promptAndToolsDigest === promptAndToolsDigest &&
      previous.cacheActivityAt !== undefined &&
      hasLikelyExpired(previous.cacheActivityAt, input.startedAt,
        promptCacheVendor(input.providerKind, input.providerBaseUrl), previous.requestedCacheTtlMs)
    ) {
      cause = PROMPT_CACHE_MISS_CAUSE.likelyExpired;
    } else {
      cause = PROMPT_CACHE_MISS_CAUSE.other;
    }
  }

  const next: PreviousPromptCacheObservation = {
    providerId: input.providerId,
    modelId: input.modelId,
    startedAt: input.startedAt,
    hadCacheActivity: hasCacheActivity || previous?.hadCacheActivity === true,
    promptAndToolsDigest,
    inputTokens,
    ...(input.requestedCacheTtlMs === undefined ? {} : { requestedCacheTtlMs: input.requestedCacheTtlMs }),
    cacheActivityAt: hasCacheActivity ? input.startedAt :
      previous?.providerId === input.providerId && previous.modelId === input.modelId &&
      previous.promptAndToolsDigest !== undefined && previous.promptAndToolsDigest === promptAndToolsDigest
        ? previous.cacheActivityAt : undefined,
  };
  previousBySession.delete(sessionId);
  previousBySession.set(sessionId, next);
  if (previousBySession.size > MAX_SESSIONS) {
    const oldest = previousBySession.keys().next().value;
    if (oldest !== undefined) previousBySession.delete(oldest);
  }

  return cause;
}

function hasLikelyExpired(
  lastActivityAt: number,
  startedAt: number,
  vendor: "anthropic" | "openai" | undefined,
  requestedCacheTtlMs: number | undefined,
): boolean {
  // Anthropic keeps a marked prefix for the TTL the previous request asked for; OpenAI evicts on
  // its own schedule, so only its longest documented retention is used. Unknown endpoints: none.
  const maximumAge = vendor === "anthropic" ? requestedCacheTtlMs : vendor === "openai" ? OPENAI_MAX_CACHE_AGE_MS : undefined;
  return maximumAge !== undefined && startedAt - lastActivityAt > maximumAge;
}

function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function digestPromptAndTools(messages: readonly unknown[], tools: readonly unknown[]): string | undefined {
  if (messages.length > 65_536 || tools.length > 65_536) return undefined;
  const systemMessages = messages.filter((message) => {
    if (message === null || typeof message !== "object") return false;
    const role = (message as { role?: unknown }).role;
    return role === "system" || role === "developer";
  });
  const digest = createHash("sha256");
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const write = (value: string): boolean => {
    bytes += Buffer.byteLength(value);
    if (bytes > 16 * 1024 * 1024) return false;
    digest.update(value);
    return true;
  };
  const visit = (value: unknown, depth: number): boolean => {
    if (++nodes > 65_536 || depth > 32) return false;
    if (value === null) return write("null");
    if (value === undefined) return write("undefined");
    if (typeof value === "string") return value.length <= 16 * 1024 * 1024 && write(JSON.stringify(value));
    if (typeof value === "boolean") return write(JSON.stringify(value));
    if (typeof value === "number") return Number.isFinite(value) && write(JSON.stringify(value));
    if (typeof value !== "object" || ancestors.has(value)) return false;
    const array = Array.isArray(value);
    if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      return false;
    const keys = array ? undefined : Object.keys(value);
    if ((array ? value.length : keys!.length) > 65_536 - nodes) return false;
    ancestors.add(value);
    let valid = write(array ? "[" : "{");
    if (array) {
      for (let index = 0; valid && index < value.length; index++) {
        valid = (index === 0 || write(",")) && visit(value[index], depth + 1);
      }
    } else {
      for (const [index, key] of keys!.sort().entries()) {
        if (!valid) break;
        valid = key.length <= 16 * 1024 * 1024 && (index === 0 || write(",")) && write(JSON.stringify(key)) && write(":") &&
          visit((value as Record<string, unknown>)[key], depth + 1);
      }
    }
    ancestors.delete(value);
    return valid && write(array ? "]" : "}");
  };
  return visit({ systemMessages, tools }, 0) ? digest.digest("hex") : undefined;
}
