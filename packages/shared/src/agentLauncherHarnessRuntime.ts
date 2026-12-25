// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Harness runtime rules for Pi and OpenCode (ledger rows 2274, 2276, 2278, 2280; specs/harness-runtime.md):
// Orvlet-owned settings/session/database folders, update-check suppression, the request fields a local
// Flint server cannot honour, and the tool-schema guidance note. Pure: no file or network access.
import { AGENT_LAUNCHER_PLACEHOLDER_KEY, AGENT_LAUNCHER_PROVIDER_ID } from "./agentLauncherCatalog.js";
import type { NormalizedAgentLauncherEndpoint } from "./agentLauncherEndpoint.js";

export type IsolatedHarnessId = "pi" | "opencode";

export interface HarnessDirectories {
  root: string;
  /** Settings, `models.json` and sessions for Pi (`PI_CODING_AGENT_DIR`). */
  config: string;
  /** Sessions and the OpenCode database. */
  data: string;
  state: string;
  cache: string;
}

/** Orvlet-owned folders for one harness under `<base>/harnesses/<id>`; never the user's own `~/.pi` or `~/.config/opencode`. */
export function harnessDirectories(base: string, id: IsolatedHarnessId): HarnessDirectories {
  const root = `${base.replace(/\/+$/, "")}/harnesses/${id}`;
  return { root, config: `${root}/config`, data: `${root}/data`, state: `${root}/state`, cache: `${root}/cache` };
}

/**
 * Environment that points a harness at its Orvlet-owned folders and stops its own update checks.
 * OpenCode resolves its folders from the XDG variables, so all four are redirected.
 */
export function harnessIsolationEnv(id: IsolatedHarnessId, dirs: HarnessDirectories): Record<string, string> {
  if (id === "pi") {
    return { PI_CODING_AGENT_DIR: dirs.config, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
  }
  return {
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_CACHE_HOME: dirs.cache,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
}

/** The short system note an OpenCode session on Flint carries (row 2280). */
export const FLINT_TOOL_GUIDANCE_NOTE = [
  "Tool use rules:",
  "- Fill every key a tool's schema marks required, with the type it declares; do not invent keys.",
  "- If a tool call is rejected as invalid, correct it from the error text; never repeat the same invalid call.",
  "- Say a task is complete only after a tool result reports success.",
].join("\n");

/** Per-model request compatibility flags for Pi's `openai-completions` API (row 2278). */
export function flintPiModelCompat(maxTokens: number): Record<string, unknown> {
  return {
    maxTokens,
    compat: {
      maxTokensField: "max_tokens",
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStrictMode: false,
    },
  };
}

/**
 * OpenCode model options for a local Flint model: no sampling fields, `limit.output` is the token limit.
 * OpenCode 2.x rejects a model whose `limit` lacks `context` ("skipped malformed recognized value", then
 * "Model unavailable"), so a conservative context window is always sent (row 2276 real run).
 */
export const FLINT_OPENCODE_CONTEXT_TOKENS = 32768;
export function flintOpenCodeModelOptions(maxTokens: number): Record<string, unknown> {
  return { temperature: false, reasoning: false, tool_call: true, limit: { context: Math.max(FLINT_OPENCODE_CONTEXT_TOKENS, maxTokens * 2), output: maxTokens } };
}

/** Folds a request field name to snake_case so camelCase, hyphenated and upper-case spellings classify alike. */
function normalizedFieldName(field: string): string {
  return field
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

const HOSTED_ONLY_FIELDS = new Set(["store", "service_tier", "metadata", "user", "parallel_tool_calls", "prompt_cache_key", "safety_identifier"]);

/**
 * Whether a top-level field belongs to a class a local Flint provider must not receive: a token-limit
 * field other than the pinned `max_tokens`, a sampling field, a reasoning/thinking field, a hosted-only
 * field, or a credential field. Classification is by the normalized name's meaning, so synonym and
 * long-form spellings (`max_output_tokens`, `repetition_penalty`, `thinkingBudget`, `client_secret`, …)
 * are dropped even though no list enumerates them. Token-count names are limits, never credentials.
 */
function isDroppedFlintField(field: string): boolean {
  const name = normalizedFieldName(field);
  if (field === "max_tokens") return false; // pinned below; other spellings of it are limit variants to drop
  if (/^max(_[a-z]+)*_tokens$/.test(name)) return true;
  if (/^(temperature|top_p|top_k|min_p|typical_p|seed|tfs_z)$/.test(name)) return true;
  if (/(_penalty|_penalties)$/.test(name) || name.startsWith("logit") || name.startsWith("mirostat")) return true;
  if (name.startsWith("reasoning") || name.includes("thinking") || name === "chain_of_thought") return true;
  if (HOSTED_ONLY_FIELDS.has(name)) return true;
  if (/api_key|secret|password|passwd|passphrase|authorization|credential|bearer/.test(name) || /(^|_)keys?$/.test(name)) return true;
  if (/(^|_)(access|refresh|id|auth|session|api)_token$/.test(name) || name === "token") return true;
  return false;
}

/** Sets a boolean `strict` to false in one tool or response-format fragment, without entering user schemas. */
function withoutStrictMode(fragment: unknown): unknown {
  if (!fragment || typeof fragment !== "object" || Array.isArray(fragment)) return fragment;
  const record = fragment as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };
  if (out.strict === true) out.strict = false;
  for (const nested of ["function", "json_schema"] as const) {
    const value = record[nested];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const inner = { ...(value as Record<string, unknown>) };
      if (inner.strict === true) inner.strict = false;
      out[nested] = inner;
    }
  }
  return out;
}

/**
 * Rewrites an OpenAI-compatible chat request for a local Flint provider: omits the sampling, hosted-only
 * and credential fields (classified by meaning, see specs/harness-runtime.md), sends `max_tokens` equal
 * to the configured limit, turns strict mode off in tool definitions and `response_format`, and
 * downgrades the `developer` role to `system`. Returns a new object; the input is never mutated.
 */
export function sanitizeLocalFlintRequest(body: Record<string, unknown>, maxTokens: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(body)) {
    if (!isDroppedFlintField(field)) out[field] = value;
  }
  out.max_tokens = maxTokens;
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((message) => {
      if (!message || typeof message !== "object") return message;
      const role = (message as { role?: unknown }).role;
      return typeof role === "string" && role.trim().toLowerCase() === "developer" ? { ...(message as object), role: "system" } : message;
    });
  }
  if (Array.isArray(out.tools)) out.tools = out.tools.map((tool) => withoutStrictMode(tool));
  if (out.response_format && typeof out.response_format === "object") out.response_format = withoutStrictMode(out.response_format);
  return out;
}

/** `models.json` for an Orvlet-owned Pi folder that points Pi at one local endpoint. */
export function piIsolatedModelsJson(endpoint: NormalizedAgentLauncherEndpoint, model: string, maxTokens: number, apiKey?: string): string {
  return `${JSON.stringify(
    {
      providers: {
        [AGENT_LAUNCHER_PROVIDER_ID]: {
          baseUrl: endpoint.base,
          api: "openai-completions",
          apiKey: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY,
          models: [{ id: model, ...flintPiModelCompat(maxTokens) }],
        },
      },
    },
    null,
    2,
  )}\n`;
}
