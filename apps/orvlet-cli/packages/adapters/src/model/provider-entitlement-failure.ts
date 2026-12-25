// Truthful entitlement, retirement and refused-setting errors
// (specs/model-capability-lifecycle.md, "Entitlement, retirement and refused settings").
//
// A provider that refuses a model for the account, says a model is no longer served, or refuses a
// speed, answer length, reasoning summary, reasoning level or image detail the request carried,
// answers with an ordinary HTTP error whose meaning is in its JSON body. Without this layer such a
// refusal surfaces as "Provider authentication failed." (403), "Model request failed." (an
// Anthropic 404) or a bare "Provider rejected the model request.", which hides both what was refused
// and which setting avoids it.
//
// This layer only relabels a refusal the provider itself identified, for the setting the request
// actually carried. It reads at most 64 KiB of a non-OK response, never retries, never sends a
// request of its own and passes every other response through unchanged, with its body unread. A
// 401 (the key was refused) is never relabeled, and on the `local` surface only refused settings
// are: a local server's "model not found" is not a retirement or an entitlement.

import {
  describeModelLifecycleRecord,
  type ProviderApiType,
  type ResolvedModelLifecycleRecord,
} from "@orvlet/provider";
import type { ModelSurface } from "@orvlet/shared/model-config";

export const MODEL_ACCESS_DENIED_CODE = "orvlet_model_access_denied";
export const MODEL_RETIRED_CODE = "orvlet_model_retired";
export const SERVICE_TIER_DENIED_CODE = "orvlet_service_tier_denied";
export const REQUEST_CONTROL_UNSUPPORTED_CODE = "orvlet_request_control_unsupported";

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_QUOTED_MESSAGE_CHARS = 300;
const CANDIDATE_STATUSES = new Set([400, 403, 404, 410, 422]);

type ProviderFetch = typeof globalThis.fetch;

/** The parts of a provider's JSON error this layer reads. */
export interface ProviderRefusal {
  readonly status: number;
  readonly message: string;
  readonly type?: string;
  readonly code?: string;
  readonly param?: string;
}

export interface ProviderRefusalContext {
  readonly modelId: string;
  readonly apiType: ProviderApiType;
  readonly surface: ModelSurface;
  /** The JSON request body as sent, to name the refused value. */
  readonly requestBody?: Record<string, unknown>;
  /** The model's availability record for this provider's surface, when the user recorded one. */
  readonly lifecycle?: ResolvedModelLifecycleRecord;
}

export interface RelabeledRefusal {
  readonly code: string;
  readonly message: string;
}

type ControlName = "serviceTier" | "verbosity" | "reasoningSummary" | "reasoningEffort" | "imageDetail" | "nativeTool";

interface ControlSpec {
  readonly name: ControlName;
  readonly label: string;
  readonly params: RegExp;
  readonly mention: RegExp;
  readonly paths: readonly (readonly string[])[];
  readonly openAiOnly: boolean;
  readonly fix: string;
}

const OPENAI_FORMATS = new Set<ProviderApiType>(["openai-responses", "openai-chat-completions"]);

const CONTROLS: readonly ControlSpec[] = [
  {
    name: "serviceTier",
    label: "speed",
    params: /^(?:service_?tier|serviceTier(?:\.type)?)$/iu,
    mention: /\bservice[_ ]?tier\b|\bserviceTier\b|\b(?:priority|flex|ultrafast) processing\b/iu,
    paths: [["service_tier"], ["serviceTier", "type"]],
    openAiOnly: false,
    fix: "Choose another speed for this task or provider, or remove it from this model's offered speeds in its settings.",
  },
  {
    name: "verbosity",
    label: "answer length",
    params: /^(?:text\.)?verbosity$/iu,
    mention: /\bverbosity\b/iu,
    paths: [["text", "verbosity"], ["verbosity"]],
    openAiOnly: false,
    fix: "Set Answer length to Not accepted in this model's settings, or clear Answer length on the provider.",
  },
  {
    name: "reasoningSummary",
    label: "reasoning summary",
    params: /^reasoning\.summary$/iu,
    mention: /\breasoning\.summary\b|\breasoning summar(?:y|ies)\b/iu,
    paths: [["reasoning", "summary"]],
    openAiOnly: true,
    fix: "Set Reasoning summary to Not accepted in this model's settings, or clear Reasoning summary on the provider.",
  },
  {
    name: "reasoningEffort",
    label: "reasoning level",
    params: /^(?:reasoning\.effort|reasoning_effort)$/iu,
    mention: /\breasoning[._]effort\b/iu,
    paths: [["reasoning", "effort"], ["reasoning_effort"]],
    // Anthropic thinking and effort rejections keep their own handling
    // (specs/anthropic-5x-compatibility.md).
    openAiOnly: true,
    fix: "Choose another reasoning level, or edit this model's reasoning levels in its settings.",
  },
  {
    name: "imageDetail",
    label: "image detail",
    params: /(?:^|\.)detail$/iu,
    mention: /\bimage detail\b|['"`]detail['"`]/iu,
    paths: [],
    openAiOnly: true,
    fix: "Remove this value from this model's image detail values in its settings, or choose another Image detail on the provider.",
  },
  {
    // A native or grammar tool the declaration asked for (specs/model-capability-lifecycle.md "Tools on the wire").
    name: "nativeTool",
    label: "native tool",
    params: /^tools(?:\[\d+\])?(?:\.(?:type|format))?$/iu,
    mention: /\bapply_patch\b|\bshell\b|\bcustom tools?\b|\bgrammar\b|\bbuilt-in tools?\b|\bonly function tools\b|\btools\[\d+\]/iu,
    paths: [],
    openAiOnly: true,
    fix: "Remove it from this model's native tools (or turn off ApplyPatch as a grammar tool) in its settings; Orvlet then sends a JSON function tool.",
  },
];

/** The first tool the body carries in a native or grammar form. */
function sentNativeTool(body: Record<string, unknown> | undefined): string | undefined {
  const tools = body?.tools;
  if (!Array.isArray(tools)) return undefined;
  for (const tool of tools) {
    if (isRecord(tool) && (tool.type === "apply_patch" || tool.type === "shell" || tool.type === "custom")) return String(tool.type);
  }
  return undefined;
}

const TIER_NAMES: Readonly<Record<string, string>> = {
  priority: "Fast",
  default: "Standard",
  flex: "Economy",
  ultrafast: "Ultrafast",
};

const ACCESS_WORDING =
  /\bnot available (?:for|to|on|with) (?:your|this|the) (?:organi[sz]ation|account|project|plan|tier|subscription|api key)\b|\bdo(?:es)? not have access\b|\bdon'?t have access\b|\bno access\b|\bnot entitled\b|\bnot (?:allowed|authori[sz]ed|permitted) to (?:use|access)\b|\bupgrade\b|\bmust be verified\b|\bverify (?:your )?organi[sz]ation\b|\brequires? (?:a |an )?(?:paid|higher|enterprise|scale)\b/iu;
const RETIRED_WORDING =
  /\b(?:deprecated|decommissioned|retired|discontinued|sunset|end[- ]of[- ]life)\b|\bno longer (?:available|supported|served|offered)\b|\bhas been (?:shut down|removed|turned off)\b/iu;
const KEY_WORDING = /\b(?:api[ -]?key|authentication|unauthori[sz]ed|invalid (?:x-api-key|token|credentials?))\b/iu;

function oneLine(text: string, max = MAX_QUOTED_MESSAGE_CHARS): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const key of path) cursor = isRecord(cursor) ? cursor[key] : undefined;
  return cursor;
}

/** The image detail values a request carried on its image parts. */
function sentImageDetail(body: Record<string, unknown> | undefined): string | undefined {
  for (const listKey of ["input", "messages"]) {
    const list = body?.[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const content = isRecord(item) ? item.content : undefined;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!isRecord(part)) continue;
        const detail = part.type === "input_image" ? part.detail : part.type === "image_url" ? readPath(part, ["image_url", "detail"]) : undefined;
        if (typeof detail === "string") return detail;
      }
    }
  }
  return undefined;
}

function sentControl(spec: ControlSpec, body: Record<string, unknown> | undefined): { path: string; value: string } | undefined {
  if (spec.name === "imageDetail") {
    const value = sentImageDetail(body);
    return value === undefined ? undefined : { path: "detail", value };
  }
  if (spec.name === "nativeTool") {
    const value = sentNativeTool(body);
    return value === undefined ? undefined : { path: "tools[].type", value };
  }
  for (const path of spec.paths) {
    const value = readPath(body, path);
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return { path: path.join("."), value: String(value) };
    }
  }
  return undefined;
}

function mentionsModel(refusal: ProviderRefusal, modelId: string): boolean {
  const lower = refusal.message.toLowerCase();
  return lower.includes(modelId.toLowerCase()) || /\bmodel\b/iu.test(refusal.message) || refusal.param === "model";
}

/**
 * Decides whether a provider's error is a refusal of the model, the model's retirement, or a
 * refused setting the request carried, and words it. Undefined keeps the existing handling.
 */
export function classifyProviderRefusal(
  refusal: ProviderRefusal,
  context: ProviderRefusalContext,
): RelabeledRefusal | undefined {
  if (refusal.status === 401 || !CANDIDATE_STATUSES.has(refusal.status)) return undefined;
  // Already labeled by a more specific layer (Ollama Cloud) or by this one.
  if (refusal.code !== undefined && /^(?:ollama_cloud_|orvlet_)/u.test(refusal.code)) return undefined;
  const quoted = oneLine(refusal.message);
  // A file-path model id can be long; the message names it within the shown error's bound.
  const model = `"${oneLine(context.modelId, 120)}"`;

  // A refused setting the request actually carried; on every surface.
  if (refusal.status === 400 || refusal.status === 403 || refusal.status === 422) {
    for (const spec of CONTROLS) {
      if (spec.openAiOnly && !OPENAI_FORMATS.has(context.apiType)) continue;
      const sent = sentControl(spec, context.requestBody);
      if (!sent) continue;
      const named =
        (refusal.param !== undefined && spec.params.test(refusal.param)) ||
        spec.mention.test(refusal.message);
      if (!named) continue;
      const tierName = spec.name === "serviceTier" ? TIER_NAMES[sent.value] : undefined;
      const setting = `${spec.label}${tierName ? ` ${tierName}` : ""} (${sent.path} "${sent.value}")`;
      const denied =
        spec.name === "serviceTier" && (refusal.status === 403 || ACCESS_WORDING.test(refusal.message));
      if (denied) {
        return {
          code: SERVICE_TIER_DENIED_CODE,
          message: `This provider refused the ${setting} for model ${model} on this account: ${quoted} Orvlet did not retry with another speed. ${spec.fix}`,
        };
      }
      return {
        code: REQUEST_CONTROL_UNSUPPORTED_CODE,
        message: `This provider refused the ${setting} for model ${model}: ${quoted} Orvlet did not retry ${spec.name === "nativeTool" ? "with function tools" : "without it"}. ${spec.fix}`,
      };
    }
  }

  if (context.surface === "local") return undefined;

  if (
    (refusal.status === 400 || refusal.status === 404 || refusal.status === 410) &&
    RETIRED_WORDING.test(refusal.message) &&
    mentionsModel(refusal, context.modelId)
  ) {
    const recorded =
      context.lifecycle && (context.lifecycle.effectiveStage === "retired" || context.lifecycle.effectiveStage === "deprecated")
        ? ` Your settings record: ${describeModelLifecycleRecord(context.lifecycle)}`
        : "";
    return {
      code: MODEL_RETIRED_CODE,
      message: `This provider says model ${model} is no longer available: ${quoted}${recorded} Orvlet did not retry or switch models. Choose another model. This applies to this provider only; other providers and models on this Mac are unchanged.`,
    };
  }

  if (refusal.status === 403 || refusal.status === 404) {
    const notFoundModel =
      refusal.code === "model_not_found" ||
      (refusal.type === "not_found_error" && mentionsModel(refusal, context.modelId));
    const permission = refusal.type === "permission_error" || refusal.code === "permission_denied";
    const access = ACCESS_WORDING.test(refusal.message) && mentionsModel(refusal, context.modelId);
    const keyOnly = KEY_WORDING.test(refusal.message) && !/\bmodel\b/iu.test(refusal.message);
    if ((notFoundModel || permission || access) && !(keyOnly && !permission)) {
      const restricted =
        context.lifecycle?.restricted === true || context.lifecycle?.accessEnded === true
          ? ` Your settings record ${context.lifecycle.accessEnded ? "ended" : "restricted"} access on this surface: ${describeModelLifecycleRecord(context.lifecycle)}`
          : "";
      return {
        code: MODEL_ACCESS_DENIED_CODE,
        message: `This provider refused model ${model} for this account: ${quoted}${restricted} Orvlet did not retry or switch models. Check the model id and that this account can use it, or choose another model.`,
      };
    }
  }
  return undefined;
}

/** Reads `{ error: { message, type, code, param } }`, `{ type: "error", error: {...} }` or `{ error: "…" }`. */
export function parseProviderRefusal(status: number, body: unknown): ProviderRefusal | undefined {
  if (!isRecord(body)) return undefined;
  const nested = isRecord(body.error) ? body.error : undefined;
  const rawMessage =
    typeof body.error === "string" ? body.error : (nested?.message ?? body.message ?? body.detail);
  if (typeof rawMessage !== "string" || !rawMessage.trim()) return undefined;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const type = text(nested?.type) ?? (body.type === "error" ? undefined : text(body.type));
  const code = text(nested?.code) ?? text(body.code);
  const param = text(nested?.param) ?? text(body.param);
  return {
    status,
    message: oneLine(rawMessage, 1_000),
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
    ...(param ? { param } : {}),
  };
}

async function readLimitedJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ERROR_BODY_BYTES) return undefined;
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) {
        // The original response is returned unread; a cancelled tee branch settles with it.
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
}

function parseRequestBody(init: RequestInit | undefined): Record<string, unknown> | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(init.body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface ProviderEntitlementFailureFetchOptions {
  readonly modelId: string;
  readonly apiType: ProviderApiType;
  readonly surface: ModelSurface;
  readonly lifecycle?: ResolvedModelLifecycleRecord;
}

export function createProviderEntitlementFailureFetch(
  fetch: ProviderFetch,
  options: ProviderEntitlementFailureFetchOptions,
): ProviderFetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (response.ok || !CANDIDATE_STATUSES.has(response.status)) return response;
    const refusal = parseProviderRefusal(response.status, await readLimitedJson(response));
    if (!refusal) return response;
    const relabeled = classifyProviderRefusal(refusal, {
      modelId: options.modelId,
      apiType: options.apiType,
      surface: options.surface,
      ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
      ...(() => {
        const requestBody = parseRequestBody(init);
        return requestBody ? { requestBody } : {};
      })(),
    });
    if (!relabeled) return response;
    void response.body?.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    return new Response(
      JSON.stringify({ error: { message: relabeled.message, type: "provider_refusal", code: relabeled.code } }),
      { status: response.status, statusText: response.statusText, headers },
    );
  };
}
