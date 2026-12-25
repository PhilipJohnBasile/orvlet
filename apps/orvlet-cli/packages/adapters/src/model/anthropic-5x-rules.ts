// Claude 5.x request rules for the Anthropic Messages format (specs/anthropic-5x-compatibility.md):
// the last body layer before a request is sent (the guard, the beta controls for replayed thinking
// and deferred tools), and the English wording of the 400s these models return for the request
// shapes they reject.
import { parseToolAdditionMarker, type Logger } from "@orvlet/contracts";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import {
  anthropicModelBindsThinkingToHistory,
  resolveAnthropicRequestRules,
  type AnthropicRequestRulesPreference,
} from "@orvlet/shared/model-config";
import { getApiCallResponseBody, getStatusCode, unwrapRetryError } from "./failure-inspection.js";

type ProviderFetch = typeof globalThis.fetch;

/** The setting a user changes, named in every error below. */
const SETTING = "Set Anthropic request rules to Claude 5.x for this model in Settings → Models";

export const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";
export const MID_CONVERSATION_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";

/** Whether a model's requests follow the Claude 5.x rules (explicit setting first, then the Auto rule). */
export function usesAnthropic5xRules(input: {
  readonly modelId: string;
  readonly baseUrl?: string | null;
  readonly properties?: { readonly anthropicRequestRules?: AnthropicRequestRulesPreference | null } | null;
}): boolean {
  return (
    resolveAnthropicRequestRules({
      preference: input.properties?.anthropicRequestRules ?? null,
      modelId: input.modelId,
      localEndpoint: isLocalNetworkProviderBaseUrl(input.baseUrl),
    }) === "5x"
  );
}

/** Whether a 5.x model's replayed thinking is bound to its history (not Claude Mythos 5.1). */
export function usesAnthropicHistoryBinding(input: { readonly modelId: string; readonly rules5x: boolean }): boolean {
  return input.rules5x && anthropicModelBindsThinkingToHistory(input.modelId);
}

/**
 * Whether an Anthropic Messages endpoint takes the beta controls: Anthropic's own API, or Amazon
 * Bedrock / Google Vertex AI through their credential sources. Gateways and proxies never get them.
 */
export function anthropicEndpointTakesBetaControls(input: {
  readonly apiType: string;
  readonly baseUrl?: string | null;
  readonly credentialSourceType?: string | null;
}): boolean {
  if (input.apiType !== "anthropic-messages") return false;
  if (input.credentialSourceType === "aws" || input.credentialSourceType === "google-adc") return true;
  try {
    const url = new URL(String(input.baseUrl ?? ""));
    return url.protocol === "https:" && url.hostname.toLowerCase() === "api.anthropic.com";
  } catch {
    return false;
  }
}

/** What the 5.x rules change for one bound model (specs/anthropic-5x-compatibility.md). */
export interface Anthropic5xPlan {
  readonly rules5x: boolean;
  /** Replayed thinking is bound to the history (not Mythos 5.1). */
  readonly historyBinding: boolean;
  /** Anthropic's API, Bedrock or Vertex: beta controls may be sent. */
  readonly betaControls: boolean;
  /** Deferred tools are declared with defer_loading and activated by tool_addition. */
  readonly deferredToolActivation: boolean;
}

export function resolveAnthropic5xPlan(input: {
  readonly modelId: string;
  readonly properties?: { readonly anthropicRequestRules?: AnthropicRequestRulesPreference | null } | null;
  readonly apiType: string;
  readonly baseUrl?: string | null;
  readonly credentialSourceType?: string | null;
}): Anthropic5xPlan {
  const rules5x = usesAnthropic5xRules(input);
  const historyBinding = usesAnthropicHistoryBinding({ modelId: input.modelId, rules5x });
  const betaControls = rules5x && anthropicEndpointTakesBetaControls(input);
  return { rules5x, historyBinding, betaControls, deferredToolActivation: betaControls };
}

/**
 * Whether Orvlet checks replayed thinking itself: history binding where the API cannot be asked to
 * drop mismatched blocks (no beta controls, or the disabled level, sent as `between_tools`).
 */
export function needsClientThinkingCheck(plan: Anthropic5xPlan, reasoningLevel: string | undefined): boolean {
  return plan.historyBinding && (!plan.betaControls || reasoningLevel === "disabled");
}

export interface Anthropic5xFetchOptions {
  readonly providerId: string;
  readonly modelId: string;
  readonly logger?: Logger;
  /** Send `drop_block` for replayed thinking whose history changed (history binding + beta controls). */
  readonly dropMismatchedThinking?: boolean;
  /** Turn tool-addition markers into `tool_addition` blocks (deferred tool activation). */
  readonly toolAdditions?: boolean;
}

/**
 * Asks the API to drop replayed thinking whose history changed: `thinking.block_binding` with
 * `drop_block` on adaptive thinking (added when the body has no `thinking`, which is the default).
 * Returns undefined when the body uses another thinking type, which rejects `block_binding`.
 */
export function withDropMismatchedThinking(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const thinking = asRecord(body.thinking);
  if (thinking && thinking.type !== "adaptive") return undefined;
  return {
    ...body,
    thinking: { ...(thinking ?? { type: "adaptive" }), block_binding: { prefix_mismatch_behavior: "drop_block" } },
  };
}

/**
 * Replaces tool-addition markers in `role: "system"` messages with `tool_addition` blocks naming
 * tools declared in `tools`; a system message left empty is removed. Returns undefined when the
 * body has no marker.
 */
export function withToolAdditionBlocks(body: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(body.messages)) return undefined;
  const declared = new Set(
    (Array.isArray(body.tools) ? body.tools : []).map((tool) => asRecord(tool)?.name).filter((name) => typeof name === "string"),
  );
  let changed = false;
  const messages: unknown[] = [];
  for (const entry of body.messages) {
    const message = asRecord(entry);
    if (message?.role !== "system" || (typeof message.content !== "string" && !Array.isArray(message.content))) {
      messages.push(entry);
      continue;
    }
    const blocks: unknown[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (!blocks.some((block) => isToolAdditionText(block))) {
      messages.push(entry);
      continue;
    }
    const content = blocks.flatMap((block): unknown[] => {
      const record = asRecord(block);
      const names = record?.type === "text" && typeof record.text === "string" ? parseToolAdditionMarker(record.text) : undefined;
      if (!names) return [block];
      changed = true;
      return names
        .filter((name) => declared.has(name))
        .map((name) => ({ type: "tool_addition", tool: { type: "tool_reference", name } }));
    });
    if (content.length > 0) messages.push({ ...message, content });
  }
  return changed ? { ...body, messages } : undefined;
}

export interface Anthropic5xBodyRepair {
  readonly body: Record<string, unknown>;
  /** Plain-English notes of what was changed; empty when the body already complied. */
  readonly changes: readonly string[];
}

/**
 * Removes the request shapes Claude 5.x models reject: a forced `tool_choice` (`any`, `tool`)
 * becomes `auto` (keeping `disable_parallel_tool_use`), and `thinking` of type `enabled` or
 * `disabled` is removed so the model runs adaptive thinking at the requested effort.
 */
export function repairAnthropic5xBody(body: Record<string, unknown>): Anthropic5xBodyRepair {
  const changes: string[] = [];
  let next = body;
  const toolChoice = asRecord(body.tool_choice);
  if (toolChoice && (toolChoice.type === "any" || toolChoice.type === "tool")) {
    const replacement: Record<string, unknown> = { type: "auto" };
    if (typeof toolChoice.disable_parallel_tool_use === "boolean") {
      replacement.disable_parallel_tool_use = toolChoice.disable_parallel_tool_use;
    }
    next = { ...next, tool_choice: replacement };
    changes.push(`tool_choice "${String(toolChoice.type)}" was sent as "auto"`);
  }
  const thinking = asRecord(body.thinking);
  if (thinking && (thinking.type === "enabled" || thinking.type === "disabled")) {
    const { thinking: _removed, ...rest } = next;
    next = rest;
    changes.push(`thinking "${String(thinking.type)}" was removed (adaptive thinking)`);
  }
  return { body: next, changes };
}

/**
 * Fetch layer for Anthropic Messages requests of a Claude 5.x model. It sits under the model's
 * reasoning-level map, so it sees the body exactly as it will be sent.
 */
export function createAnthropic5xRequestGuardFetch(fetch: ProviderFetch, options: Anthropic5xFetchOptions): ProviderFetch {
  return async (input, init) => {
    if (typeof init?.body !== "string") return fetch(input, init);
    let parsed: unknown;
    try {
      parsed = JSON.parse(init.body);
    } catch {
      return fetch(input, init);
    }
    const original = asRecord(parsed);
    if (!original) return fetch(input, init);
    const repaired = repairAnthropic5xBody(original);
    if (repaired.changes.length > 0) {
      options.logger?.warn("Adjusted a request the model would reject (Claude 5.x request rules)", {
        module: "adapters.model",
        event: "model.anthropic_5x.request_adjusted",
        providerId: options.providerId,
        modelId: options.modelId,
        changes: repaired.changes,
      });
    }
    let body = repaired.body;
    const betas: string[] = [];
    if (options.toolAdditions) {
      const withAdditions = withToolAdditionBlocks(body);
      if (withAdditions) {
        body = withAdditions;
        betas.push(MID_CONVERSATION_TOOL_CHANGES_BETA);
      }
    }
    if (options.dropMismatchedThinking) {
      const withDrop = withDropMismatchedThinking(body);
      if (withDrop) {
        body = withDrop;
        betas.push(THINKING_BINDING_CONTROLS_BETA);
      }
    }
    if (body === original) return fetch(input, init);
    return fetch(input, { ...init, headers: withBetas(init.headers, betas), body: JSON.stringify(body) });
  };
}

function withBetas(headers: HeadersInit | undefined, betas: readonly string[]): Headers {
  const next = new Headers(headers);
  if (betas.length === 0) return next;
  const current = (next.get("anthropic-beta") ?? "").split(",").map((beta) => beta.trim()).filter(Boolean);
  next.set("anthropic-beta", [...new Set([...current, ...betas])].join(","));
  return next;
}

/**
 * English description of a 400 a Claude 5.x model returns for a rejected request shape, naming the
 * setting; undefined for any other failure. Matches only the documented wording.
 */
export function describeAnthropic5xRejection(error: unknown): string | undefined {
  const unwrapped = unwrapRetryError(error);
  if (getStatusCode(unwrapped) !== 400) return undefined;
  const text = `${errorMessage(unwrapped)}\n${bodyText(getApiCallResponseBody(unwrapped))}`;
  const lower = text.toLowerCase();
  if (lower.includes("tool_choice") && /\\?"(?:any|tool)\\?"/.test(lower) && lower.includes("not supported")) {
    return `The model rejected forced tool use (tool_choice "any" or "tool"). ${SETTING} so Orvlet sends tool_choice "auto" with an instruction instead.`;
  }
  if (lower.includes("thinking.type.between_tools") || (lower.includes("between_tools") && lower.includes("not supported"))) {
    return 'The model rejected thinking type "between_tools" (the disabled reasoning level). Choose a different reasoning level for this model.';
  }
  if (lower.includes("effort") && lower.includes("when thinking is disabled")) {
    return 'The model rejected thinking type "between_tools" (the disabled reasoning level) at this effort. Choose a different reasoning level for this model.';
  }
  const thinkingType = /thinking\.type\.(enabled|disabled)/i.exec(text)?.[1]?.toLowerCase();
  if (thinkingType && lower.includes("not supported")) {
    return `The model rejected the thinking setting "${thinkingType}" (thinking.type). ${SETTING}, or choose a different reasoning level.`;
  }
  if (isBoundThinkingRejection(lower)) {
    return `The model rejected thinking blocks replayed from earlier in the conversation because the history changed (compaction, rewind, an edit or a model switch). ${SETTING} so Orvlet removes them.`;
  }
  return undefined;
}

/** The documented 5.x wording for a replayed thinking block whose history changed. */
export function isBoundThinkingRejection(lowerCaseMessage: string): boolean {
  return (
    lowerCaseMessage.includes("invalid `signature` in `thinking` block") ||
    lowerCaseMessage.includes("bound to a different conversation")
  );
}

function isToolAdditionText(block: unknown): boolean {
  const record = asRecord(block);
  return record?.type === "text" && typeof record.text === "string" && parseToolAdditionMarker(record.text) !== undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return "";
  try {
    return JSON.stringify(body);
  } catch {
    return "";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }
  return String(error ?? "");
}
