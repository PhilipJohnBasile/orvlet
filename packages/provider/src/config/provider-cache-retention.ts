// Prompt cache retention (specs/provider-cache-controls.md, "Retention"): sent only to OpenAI's and
// Anthropic's own API hosts. The Anthropic TTL is written onto the request's existing
// `cache_control` marks; no mark is ever added for it.

import type { ProviderRequestOptions } from "./provider-data-schema.js";
import type { ProviderRequestOptionField } from "./provider-request-options.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const PROMPT_CACHE_RETENTION_NOT_SENT = (api: string): string =>
  `Not sent: only OpenAI's API (api.openai.com) and Anthropic's API (api.anthropic.com) accept a prompt cache retention; ${api} here has none.`;

/** The vendor whose own API host a base URL names; only those hosts get a cache retention. */
export function promptCacheRetentionVendor(baseUrl: string | null | undefined): "openai" | "anthropic" | undefined {
  if (!baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "api.openai.com") return "openai";
  if (host === "api.anthropic.com") return "anthropic";
  return undefined;
}

export function promptCacheRetentionField(
  endpoint: "openai-api" | "anthropic-messages" | "other",
  baseUrl: string | null | undefined,
  retention: NonNullable<ProviderRequestOptions["promptCacheRetention"]>,
): ProviderRequestOptionField | undefined {
  const vendor = promptCacheRetentionVendor(baseUrl);
  if (vendor === "openai" && endpoint === "openai-api") {
    return {
      option: "promptCacheRetention",
      path: ["prompt_cache_retention"],
      value: retention === "extended" ? "24h" : "in_memory",
    };
  }
  if (vendor === "anthropic" && endpoint === "anthropic-messages") {
    return {
      option: "promptCacheRetention",
      path: ["ttl"],
      value: retention === "extended" ? "1h" : "5m",
      target: "anthropic-cache-marks",
    };
  }
  return undefined;
}

/** Mark holders Orvlet's Anthropic requests can carry: system blocks, message content blocks, tools. */
const MAX_CACHE_MARK_HOLDERS = 4_096;

/** Anthropic's own rank of a TTL: a longer TTL must come before a shorter one in the prompt. */
function ttlRank(ttl: string): number {
  return ttl === "1h" ? 2 : 1;
}

/**
 * Writes a TTL into every Anthropic `cache_control` mark of the body that has none. Never adds a
 * mark. Marks are visited in Anthropic's prompt order (tools, system, messages): a TTL longer than
 * one an earlier mark already carries is not written (Anthropic refuses a longer TTL after a
 * shorter one), so such marks keep the default. Returns how many marks changed and a TTL a mark
 * already had.
 */
export function patchAnthropicCacheMarks(
  body: Record<string, unknown>,
  field: ProviderRequestOptionField,
): { body: Record<string, unknown>; written: number; keptValue?: string } {
  let written = 0;
  let keptValue: string | undefined;
  let visited = 0;
  let shortestEarlierRank = Number.POSITIVE_INFINITY;
  const patchHolder = (holder: unknown): unknown => {
    if (++visited > MAX_CACHE_MARK_HOLDERS || !isRecord(holder) || !isRecord(holder.cache_control)) return holder;
    const mark = holder.cache_control;
    if (typeof mark.ttl === "string") {
      keptValue ??= mark.ttl;
      shortestEarlierRank = Math.min(shortestEarlierRank, ttlRank(mark.ttl));
      return holder;
    }
    if (mark.ttl !== undefined) return holder;
    if (ttlRank(field.value) > shortestEarlierRank) {
      // Left without a TTL: Anthropic's default (5 minutes), which keeps the order valid.
      shortestEarlierRank = Math.min(shortestEarlierRank, ttlRank("5m"));
      return holder;
    }
    written += 1;
    shortestEarlierRank = Math.min(shortestEarlierRank, ttlRank(field.value));
    return { ...holder, cache_control: { ...mark, ttl: field.value } };
  };
  const patchList = (list: unknown): unknown => {
    if (!Array.isArray(list)) return list;
    let changed = false;
    const next = list.map((item) => {
      const patched = patchHolder(item);
      if (patched !== item) changed = true;
      return patched;
    });
    return changed ? next : list;
  };
  let result = body;
  const tools = patchList(body.tools);
  if (tools !== body.tools) result = { ...result, tools };
  const system = patchList(body.system);
  if (system !== body.system) result = { ...result, system };
  if (Array.isArray(body.messages)) {
    let changed = false;
    const messages = body.messages.map((message) => {
      if (!isRecord(message)) return message;
      const holder = patchHolder(message);
      const content = patchList((holder as Record<string, unknown>).content);
      if (holder === message && content === message.content) return message;
      changed = true;
      return content === (holder as Record<string, unknown>).content
        ? holder
        : { ...(holder as Record<string, unknown>), content };
    });
    if (changed) result = { ...result, messages };
  }
  return { body: result, written, ...(keptValue === undefined ? {} : { keptValue }) };
}
