// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure structured assertions over captured wire requests across all 3 Orvlet wire protocols:
// anthropic-messages, openai-chat-completions, and openai-responses (row 3323).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { REDACTION_PLACEHOLDER, type CapturedWireRequest, type NetworkCaptureArtifact } from "./network-capture-proxy.ts";

export type WireProtocol = "anthropic-messages" | "openai-chat-completions" | "openai-responses" | "unknown";
export interface ExposedToolInfo { name: string; description?: string; schema: unknown; raw: unknown }
export interface ExtractedToolCall { callId: string; name: string; arguments: unknown }
export interface ExtractedToolResult { callId: string; content: string; isError: boolean }
export interface SystemPromptStabilityResult { stable: true; digest: string; turnCount: number; byteLength: number }
export interface ExpectedToolCallPair { callId: string; name?: string; contentIncludes?: string; isError?: boolean }
export interface ToolAssertionSpec {
  required?: readonly string[];
  forbidden?: readonly string[];
  exact?: readonly string[];
  schemas?: Readonly<Record<string, (schema: unknown, tool: ExposedToolInfo) => boolean | void>>;
}
export interface ForbiddenHeaderCheckOptions {
  allowedCustomHeaders?: readonly string[];
  allowOpenCodeSession?: boolean;
  strictProtocolAllowlist?: boolean;
  extraForbiddenPatterns?: readonly RegExp[];
}
export interface RequestFilterQuery {
  protocol?: WireProtocol;
  includeTitleRequests?: boolean;
  includes?: readonly string[];
  excludes?: readonly string[];
  lastUserMessageIncludes?: readonly string[];
  lastUserMessageExcludes?: readonly string[];
}

const FORBIDDEN_HEADER_PATTERNS: readonly RegExp[] = [
  /^x-(?:request|query|session)-id$/i,
  /^x-orvlet-(?:trace-id|session-type|agent|app-version)/i,
  /^x-openrouter-|^http-referer$|^x-platform$/i,
  /telemetry|device|mid\b|fingerprint|installation|subject|client-language|client-timezone|locale|timezone|os-version|os-category|release-channel/i,
];
const ALLOWED_X_PROTOCOL_HEADERS = new Set([
  "x-api-key", "x-title", "x-stainless-lang", "x-stainless-package-version", "x-stainless-os",
  "x-stainless-arch", "x-stainless-runtime", "x-stainless-runtime-version", "x-stainless-retry-count", "x-stainless-timeout",
]);
const LEAKED_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/i,
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9._-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

const asObj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const asRecords = (source: readonly CapturedWireRequest[] | NetworkCaptureArtifact): readonly CapturedWireRequest[] =>
  Array.isArray(source) ? source : (source as NetworkCaptureArtifact).records;
const parseMaybeJson = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return v; }
};

export function isModelRequestPath(path: string): boolean {
  return path.includes("/messages") || path.includes("/chat/completions") || path.includes("/responses");
}

export function detectWireProtocol(path: string, requestJson?: unknown): WireProtocol {
  if (path.includes("/messages")) return "anthropic-messages";
  if (path.includes("/chat/completions")) return "openai-chat-completions";
  if (path.includes("/responses")) return "openai-responses";
  const obj = asObj(requestJson);
  if (!obj) return "unknown";
  if ("instructions" in obj || Array.isArray(obj.input) || typeof obj.input === "string") return "openai-responses";
  if ("anthropic_version" in obj || "system" in obj) return "anthropic-messages";
  if (Array.isArray(obj.messages)) return "openai-chat-completions";
  return "unknown";
}

export function jsonContainsText(value: unknown, expected: string): boolean {
  if (typeof value === "string") return value.includes(expected);
  if (Array.isArray(value)) return value.some((item) => jsonContainsText(item, expected));
  const obj = asObj(value);
  return obj ? Object.values(obj).some((child) => jsonContainsText(child, expected)) : false;
}

function readContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const obj = asObj(part);
      if (!obj) return "";
      if (typeof obj.text === "string") return obj.text;
      if (typeof obj.output_text === "string") return obj.output_text;
      if (obj.type === "tool_result") return readContentText(obj.content);
      if (obj.type === "function_call_output") return typeof obj.output === "string" ? obj.output : JSON.stringify(obj.output ?? "");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function extractLatestUserMessageText(requestJson: unknown): string {
  const body = asObj(requestJson);
  if (!body) return "";
  if (typeof body.input === "string") return body.input;
  if (Array.isArray(body.input)) {
    for (let i = body.input.length - 1; i >= 0; i -= 1) {
      const item = asObj(body.input[i]);
      if (item?.role === "user") return readContentText(item.content);
      if (item?.type === "function_call_output") return readContentText(item.output);
    }
  }
  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i -= 1) {
      const msg = asObj(body.messages[i]);
      if (msg?.role === "user" || msg?.role === "tool") return readContentText(msg.content);
    }
  }
  return "";
}

export function extractExposedTools(requestJson: unknown): ExposedToolInfo[] {
  const tools = asObj(requestJson)?.tools;
  if (!Array.isArray(tools)) return [];
  const results: ExposedToolInfo[] = [];
  for (const tool of tools) {
    const obj = asObj(tool);
    if (!obj) continue;
    const target = typeof obj.name === "string" ? obj : asObj(obj.function);
    if (target && typeof target.name === "string") {
      results.push({
        name: target.name,
        description: typeof target.description === "string" ? target.description : undefined,
        schema: target.input_schema ?? target.parameters ?? null,
        raw: tool,
      });
    }
  }
  return results;
}

export function extractToolCalls(requestJson: unknown): ExtractedToolCall[] {
  const body = asObj(requestJson);
  if (!body) return [];
  const calls: ExtractedToolCall[] = [];
  if (Array.isArray(body.messages)) {
    for (const raw of body.messages) {
      const msg = asObj(raw);
      if (!msg) continue;
      if (Array.isArray(msg.tool_calls)) {
        for (const rawCall of msg.tool_calls) {
          const tc = asObj(rawCall);
          const fn = asObj(tc?.function);
          if (typeof tc?.id === "string" && typeof fn?.name === "string") {
            calls.push({ callId: tc.id, name: fn.name, arguments: parseMaybeJson(fn.arguments) });
          }
        }
      }
      if (Array.isArray(msg.content)) {
        for (const rawBlock of msg.content) {
          const b = asObj(rawBlock);
          if (b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
            calls.push({ callId: b.id, name: b.name, arguments: b.input ?? {} });
          }
        }
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const rawItem of body.input) {
      const item = asObj(rawItem);
      if (item?.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string") {
        calls.push({ callId: item.call_id, name: item.name, arguments: parseMaybeJson(item.arguments) });
      }
    }
  }
  return calls;
}

export function extractToolResults(requestJson: unknown): ExtractedToolResult[] {
  const body = asObj(requestJson);
  if (!body) return [];
  const results: ExtractedToolResult[] = [];
  if (Array.isArray(body.messages)) {
    for (const raw of body.messages) {
      const msg = asObj(raw);
      if (!msg) continue;
      if (msg.role === "tool" && typeof msg.tool_call_id === "string") {
        results.push({ callId: msg.tool_call_id, content: readContentText(msg.content), isError: msg.is_error === true });
      }
      if (Array.isArray(msg.content)) {
        for (const rawBlock of msg.content) {
          const b = asObj(rawBlock);
          if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
            results.push({ callId: b.tool_use_id, content: readContentText(b.content), isError: b.is_error === true });
          }
        }
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const rawItem of body.input) {
      const item = asObj(rawItem);
      if (item?.type === "function_call_output" && typeof item.call_id === "string") {
        results.push({
          callId: item.call_id,
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
          isError: item.is_error === true,
        });
      }
    }
  }
  return results;
}

function stripCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  const obj = asObj(value);
  if (!obj) return value;
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== "cache_control").map(([k, v]) => [k, stripCacheControl(v)]));
}

export function extractSystemPrompt(requestJson: unknown, options: { stripCacheControl?: boolean } = {}): unknown {
  const body = asObj(requestJson);
  if (!body) return null;
  let extracted: unknown = null;
  if (body.system !== undefined) {
    extracted = body.system;
  } else if (body.instructions !== undefined) {
    const leading = Array.isArray(body.input)
      ? body.input.filter((item) => { const role = asObj(item)?.role; return role === "system" || role === "developer"; })
      : [];
    extracted = leading.length > 0 ? { instructions: body.instructions, leading } : body.instructions;
  } else if (Array.isArray(body.messages)) {
    const leading: unknown[] = [];
    for (const msg of body.messages) {
      const role = asObj(msg)?.role;
      if (role !== "system" && role !== "developer") break;
      leading.push(msg);
    }
    extracted = leading.length > 0 ? leading : null;
  }
  return options.stripCacheControl ? stripCacheControl(extracted) : extracted;
}

export function filterModelRequests(source: readonly CapturedWireRequest[] | NetworkCaptureArtifact, query: RequestFilterQuery = {}): CapturedWireRequest[] {
  return asRecords(source).filter((record) => {
    if (record.method.toUpperCase() !== "POST" || !isModelRequestPath(record.path)) return false;
    if (query.protocol && detectWireProtocol(record.path, record.requestJson) !== query.protocol) return false;
    if (!query.includeTitleRequests && jsonContainsText(record.requestJson, "Generate a concise title")) return false;
    if ((query.includes ?? []).some((n) => !jsonContainsText(record.requestJson, n))) return false;
    if ((query.excludes ?? []).some((n) => jsonContainsText(record.requestJson, n))) return false;
    if (query.lastUserMessageIncludes?.length || query.lastUserMessageExcludes?.length) {
      const latest = extractLatestUserMessageText(record.requestJson);
      if ((query.lastUserMessageIncludes ?? []).some((n) => !latest.includes(n))) return false;
      if ((query.lastUserMessageExcludes ?? []).some((n) => latest.includes(n))) return false;
    }
    return true;
  });
}

export function getLatestToolResultByCallId(source: readonly CapturedWireRequest[] | NetworkCaptureArtifact, callId: string): ExtractedToolResult | null {
  const records = asRecords(source);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const hit = extractToolResults(records[i]?.requestJson).findLast((item) => item.callId === callId);
    if (hit) return hit;
  }
  return null;
}

const isWireRecord = (v: unknown): v is CapturedWireRequest => Boolean(asObj(v) && "requestHeaders" in (v as object) && "path" in (v as object));

export function assertExposedTools(request: CapturedWireRequest | unknown, spec: ToolAssertionSpec): ExposedToolInfo[] {
  const tools = extractExposedTools(isWireRecord(request) ? request.requestJson : request);
  const names = tools.map((t) => t.name);
  if (spec.exact) assert.deepEqual([...names].sort(), [...spec.exact].sort(), `Exposed tools mismatch: got [${names.join(", ")}]`);
  for (const reqTool of spec.required ?? []) assert.ok(names.includes(reqTool), `Required tool "${reqTool}" missing from [${names.join(", ")}]`);
  for (const badTool of spec.forbidden ?? []) assert.ok(!names.includes(badTool), `Forbidden tool "${badTool}" was unexpectedly exposed`);
  for (const [toolName, validator] of Object.entries(spec.schemas ?? {})) {
    const tool = tools.find((t) => t.name === toolName);
    assert.ok(tool, `Cannot validate schema for missing tool "${toolName}"`);
    if (validator(tool.schema, tool) === false) assert.fail(`Schema validation failed for tool "${toolName}"`);
  }
  return tools;
}

export function assertToolResultPairing(request: CapturedWireRequest | unknown, expectedPairs?: readonly ExpectedToolCallPair[]): { calls: ExtractedToolCall[]; results: ExtractedToolResult[] } {
  const body = isWireRecord(request) ? request.requestJson : request;
  const calls = extractToolCalls(body);
  const results = extractToolResults(body);
  const callById = new Map(calls.map((c) => [c.callId, c]));
  const resultById = new Map(results.map((r) => [r.callId, r]));
  for (const call of calls) assert.ok(resultById.has(call.callId), `Unpaired tool call "${call.name}" (${call.callId}) has no matching tool result`);
  for (const result of results) assert.ok(callById.has(result.callId), `Orphaned tool result "${result.callId}" has no matching tool call`);
  for (const exp of expectedPairs ?? []) {
    const call = callById.get(exp.callId);
    const result = resultById.get(exp.callId);
    assert.ok(call && result, `Expected paired tool call/result "${exp.callId}" missing from wire history`);
    if (exp.name !== undefined) assert.equal(call.name, exp.name, `Tool name mismatch for ${exp.callId}`);
    if (exp.isError !== undefined) assert.equal(result.isError, exp.isError, `Tool error flag mismatch for ${exp.callId}`);
    if (exp.contentIncludes !== undefined) assert.ok(result.content.includes(exp.contentIncludes), `Tool result ${exp.callId} missing "${exp.contentIncludes}"`);
  }
  return { calls, results };
}

export function assertSystemPromptByteStability(
  source: readonly CapturedWireRequest[] | NetworkCaptureArtifact,
  options: { stripCacheControl?: boolean; requireNonEmpty?: boolean } = {},
): SystemPromptStabilityResult {
  const requests = asRecords(source);
  assert.ok(requests.length > 0, "Cannot verify system prompt stability on an empty request list");
  const firstBytes = Buffer.from(JSON.stringify(extractSystemPrompt(requests[0]?.requestJson, options)), "utf8");
  if (options.requireNonEmpty) assert.notEqual(firstBytes.toString("utf8"), "null", "Expected a non-empty system prompt on turn 0");
  const baselineDigest = createHash("sha256").update(firstBytes).digest("hex");
  for (let i = 1; i < requests.length; i += 1) {
    const currBytes = Buffer.from(JSON.stringify(extractSystemPrompt(requests[i]?.requestJson, options)), "utf8");
    const currDigest = createHash("sha256").update(currBytes).digest("hex");
    assert.equal(currDigest, baselineDigest, `System prompt drifted on turn ${i}: expected ${baselineDigest.slice(0, 16)}, got ${currDigest.slice(0, 16)}`);
  }
  return { stable: true, digest: baselineDigest, turnCount: requests.length, byteLength: firstBytes.byteLength };
}

export function assertNoForbiddenHeaders(source: readonly CapturedWireRequest[] | NetworkCaptureArtifact, options: ForbiddenHeaderCheckOptions = {}): void {
  const requests = asRecords(source);
  const customAllowed = new Set((options.allowedCustomHeaders ?? []).map((h) => h.toLowerCase()));
  if (options.allowOpenCodeSession) customAllowed.add("x-opencode-session");
  const strictAllowlist = options.strictProtocolAllowlist ?? true;
  const patterns = [...FORBIDDEN_HEADER_PATTERNS, ...(options.extraForbiddenPatterns ?? [])];
  for (const [index, request] of requests.entries()) {
    for (const rawName of Object.keys(request.requestHeaders)) {
      const name = rawName.toLowerCase();
      for (const pattern of patterns) assert.doesNotMatch(name, pattern, `Request #${index} (${request.path}) carried forbidden header "${name}"`);
      if (strictAllowlist && name.startsWith("x-") && !ALLOWED_X_PROTOCOL_HEADERS.has(name) && !customAllowed.has(name)) {
        assert.fail(`Request #${index} (${request.path}) carried unexpected vendor/non-protocol header "${name}"`);
      }
    }
    if (detectWireProtocol(request.path, request.requestJson) === "anthropic-messages") {
      const metadata = asObj(asObj(request.requestJson)?.metadata);
      assert.equal(metadata?.user_id, undefined, `Request #${index} (${request.path}) must not send Anthropic metadata.user_id`);
    }
  }
}

export function assertFixtureConsumptionOrder(
  source: readonly CapturedWireRequest[] | NetworkCaptureArtifact,
  expectedFixtureIds: readonly string[],
  options: { includeTitleRequests?: boolean } = {},
): string[] {
  const actual = filterModelRequests(source, { includeTitleRequests: options.includeTitleRequests }).map((r) => r.replay?.fixtureId ?? "<unmatched>");
  assert.deepEqual(actual, [...expectedFixtureIds], `Fixture consumption order mismatch: expected [${expectedFixtureIds.join(" -> ")}], got [${actual.join(" -> ")}]`);
  return actual;
}

export function assertAllCapturedSecretsRedacted(artifact: NetworkCaptureArtifact): void {
  const serialized = JSON.stringify(artifact);
  for (const pattern of LEAKED_SECRET_PATTERNS) assert.doesNotMatch(serialized, pattern, `Unredacted secret pattern ${pattern} leaked into artifact`);
  for (const record of artifact.records) {
    for (const key of ["authorization", "x-api-key", "api-key", "cookie", "proxy-authorization"]) {
      if (key in record.requestHeaders) assert.equal(record.requestHeaders[key], REDACTION_PLACEHOLDER, `Header "${key}" was not redacted`);
    }
    if ("set-cookie" in record.responseHeaders) assert.equal(record.responseHeaders["set-cookie"], REDACTION_PLACEHOLDER, `Header "set-cookie" was not redacted`);
  }
}
