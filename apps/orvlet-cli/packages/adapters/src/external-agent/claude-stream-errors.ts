// Pure error and compaction-outcome classification for Claude Code stream-json frames
// (specs/external-agents.md, rows 3236 & 3106).
import type { ExternalAgentCompactResult } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { describeClaudeLimit, isSubscriptionLimit } from "./claude-limit-message.js";
import { claudeResultText } from "./claude-subagent.js";
import { ExternalAgentError } from "./errors.js";

const LIMIT_ERROR_CODES = new Set(["rate_limit", "rate_limit_error"]);

const NON_AUTH_ERROR_CODES = new Set([
  "oauth_org_not_allowed",
  "oauth_not_allowed_for_organization",
  "billing_error",
  "permission_error",
  "overloaded_error",
  "invalid_request",
  "invalid_request_error",
  "server_error",
  "api_error",
  "max_output_tokens",
]);

const AUTH_ERROR_CODES = new Set([
  "authentication_failed",
  "authentication_error",
  "unauthenticated",
  "auth_required",
]);

const BILLING_OR_ORG_ERROR_PATTERN =
  /oauth_not_allowed_for_organization|oauth_org_not_allowed|\bbilling_error\b|\bpermission_error\b|\bpayment\s+is\s+past\s+due\b|\bpast\s+due\b|\bbilling\b|\bcredit\s+balance\b|\binsufficient\s+credits?\b|\bspending\s+limit\b|\busage\s+limit\b|\brate[_ ]limit\b|\bnot\s+allowed\s+for\s+(?:this|your)?\s*organization\b|\borganization\s+(?:is\s+)?(?:disabled|suspended|not\s+allowed)\b|\b403\b|\bforbidden\b/iu;

const AUTH_REQUIRED_PATTERN =
  /\bnot\s+logged\s+in\b|\brun\s+\/login\b|\bclaude\s+login\b|\b(?:please|must|need(?:s)?\s+to)\s+(?:run\s+\/login|log\s*in|sign\s*in|authenticate)\b|\b(?:log\s*in|sign\s*in)\s+required\b|\bauthentication\s+(?:failed|error|required)\b|\b(?:failed|could\s+not|unable)\s+to\s+authenticate\b|\bunauthenticated\b|\bunauthorized\b|\b(?:invalid|missing|expired|no)\s+(?:external\s+|anthropic\s+)?api[_ ]key\b|\bapi[_ ]key\s+(?:is\s+)?(?:invalid|missing|required|expired|not\s+(?:found|set))\b|\b(?:401|authentication_error|authentication_failed)\b/iu;

const LOCAL_COMMAND_TAG = /^<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>$/iu;

const CLAUDE_COMPACT_REFUSAL_PATTERN =
  /\b(?:not\s+enough\s+(?:messages|context|conversation|history)\s+to\s+compact|nothing\s+to\s+compact|no\s+(?:messages|conversation|context|history)\s+to\s+compact|too\s+(?:few\s+messages|short)\s+to\s+compact|(?:cannot|can't|could\s+not|couldn't|unable\s+to|failed\s+to|did\s+not|didn't)\s+compact|compaction\s+(?:failed|skipped|unavailable|not\s+needed)|compact(?:ing)?\s+failed|error\s+(?:compacting|during\s+compaction)|unknown\s+(?:command|skill)\s*:\s*\/?compact)\b/iu;

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const next = value.trim();
  return next.length > 0 ? next : undefined;
}

/** True when a Claude stream-json `assistant` frame carries a synthetic API error rather than assistant reply text. */
export function isClaudeApiErrorAssistantFrame(message: Record<string, unknown>): boolean {
  return message.is_api_error_message === true || trimmed(message.error) !== undefined;
}

/** Extracts fallback error code and text from a synthetic API error `assistant` frame. */
export function extractClaudeApiError(message: Record<string, unknown>): { code?: string; detail?: string } {
  const nestedError = asRecord(message.error);
  const code = trimmed(message.error) ?? trimmed(nestedError.code) ?? trimmed(nestedError.type);
  const detail = trimmed(claudeResultText(asRecord(message.message).content));
  return {
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Classifies a Claude stream-json `result` (`is_error: true`) frame into an accurate `ExternalAgentError`. */
export function classifyClaudeResultError(input: {
  title: string;
  message: Record<string, unknown>;
  fallbackCode?: string;
  fallbackDetail?: string;
}): ExternalAgentError {
  const { title, message, fallbackCode, fallbackDetail } = input;
  const errorsText = Array.isArray(message.errors)
    ? message.errors
        .map(String)
        .map((entry) => entry.trim())
        .filter(Boolean)
        .join("; ")
    : "";
  const detail = trimmed(message.result) ?? (errorsText || undefined) ?? trimmed(fallbackDetail) ?? "The turn failed.";
  const nestedError = asRecord(message.error);
  const codes = [
    trimmed(message.api_error_code),
    trimmed(message.error),
    trimmed(nestedError.code),
    trimmed(nestedError.type),
    trimmed(fallbackCode),
  ]
    .filter((code): code is string => code !== undefined)
    .map((code) => code.toLowerCase());

  if (codes.some((code) => LIMIT_ERROR_CODES.has(code)) || isSubscriptionLimit(detail)) {
    return new ExternalAgentError("agent_error", `${title}: ${describeClaudeLimit(detail)}`);
  }
  if (codes.some((code) => NON_AUTH_ERROR_CODES.has(code)) || BILLING_OR_ORG_ERROR_PATTERN.test(detail)) {
    return new ExternalAgentError("agent_error", `${title}: ${detail}`);
  }
  if (codes.some((code) => AUTH_ERROR_CODES.has(code)) || AUTH_REQUIRED_PATTERN.test(detail)) {
    return new ExternalAgentError(
      "auth_required",
      `${title} needs you to sign in. Sign in with its own command line tool, then try again. Orvlet does not sign in for other agents. (${detail})`,
    );
  }
  return new ExternalAgentError("agent_error", `${title}: ${detail}`);
}

function normalizeCompactDetail(raw: string | undefined): string {
  const value = trimmed(raw);
  if (!value) return "";
  return trimmed(LOCAL_COMMAND_TAG.exec(value)?.[1]) ?? value;
}

/** True when Claude's `/compact` output explicitly reports that compaction did not happen. */
export function isClaudeCompactRefusal(detail: string): boolean {
  const normalized = normalizeCompactDetail(detail);
  if (!normalized) return false;
  if (normalized.length <= 500) return CLAUDE_COMPACT_REFUSAL_PATTERN.test(normalized);
  const firstLine = normalized.split(/\r?\n/u, 1)[0] ?? "";
  return CLAUDE_COMPACT_REFUSAL_PATTERN.test(firstLine.slice(0, 300));
}

/** Maps a completed Claude `/compact` turn to a truthful `ExternalAgentCompactResult`. */
export function classifyClaudeCompactOutcome(input: {
  title: string;
  resultText?: string;
  assistantText?: string;
  sawCompactBoundary: boolean;
}): ExternalAgentCompactResult {
  if (!input.sawCompactBoundary) {
    const resultDetail = normalizeCompactDetail(input.resultText);
    if (resultDetail && isClaudeCompactRefusal(resultDetail)) {
      return {
        supported: false,
        message: `${input.title} did not compact its context: ${resultDetail}`,
      };
    }
    const assistantDetail = normalizeCompactDetail(input.assistantText);
    if (assistantDetail && isClaudeCompactRefusal(assistantDetail)) {
      return {
        supported: false,
        message: `${input.title} did not compact its context: ${assistantDetail}`,
      };
    }
  }
  return { supported: true, message: `${input.title} compacted its context.` };
}
