// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline external-agent MCP OAuth sign-in detection and strict URL validation
// (specs/composer-and-thread-ergonomics.md). Pure, adapter-agnostic, never handles secrets.

export type ExternalMcpAgentKind = "claude-code" | "codex" | "acp" | "generic";

export interface ExternalMcpSignInUrlValidationResult {
  valid: boolean;
  url?: string;
  host?: string;
  isLoopback?: boolean;
  reason?: string;
}

export interface ExternalMcpSignInStructuredHint {
  serverName?: string;
  authUrl?: string;
  url?: string;
  errorCode?: string;
  agentKind?: ExternalMcpAgentKind;
  reason?: string;
}

export interface ExternalMcpSignInDetectionInput {
  text?: string;
  toolName?: string;
  errorCode?: string;
  errorMessage?: string;
  outputText?: string;
  agentKind?: ExternalMcpAgentKind;
  structured?: ExternalMcpSignInStructuredHint;
}

export interface ExternalMcpSignInPrompt {
  serverName: string;
  authUrl?: string;
  authHost?: string;
  isLoopback?: boolean;
  agentKind: ExternalMcpAgentKind;
  reason: string;
  fingerprint: string;
  rejectedUrlReason?: string;
}

const MAX_URL_LENGTH = 2048;
const MAX_SERVER_NAME_LENGTH = 120;
const MAX_REASON_LENGTH = 240;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const MCP_SIGNAL_RE =
  /\b(?:mcp|model\s+context\s+protocol|oauth_consent_required|mcp_auth_required|mcp__[a-z0-9_.-]+)\b/iu;
const AUTH_SIGNAL_RE =
  /\b(?:auth(?:enticat(?:e|ion)|oriz(?:e|ation))?|oauth|oauth_consent_required|mcp_auth_required|authorization_required|sign[\s-]?in|log[\s-]?in|unauthorized|401|token\s+expired|re-?authenticate|consent|credentials?\s+(?:required|expired|missing))\b/iu;
const RAW_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/giu;
const DANGEROUS_SCHEME_RE = /\b(?:javascript|data|vbscript|file|ftp):[^\s<>"'`]+/giu;

const SERVER_NAME_PATTERNS: readonly RegExp[] = [
  /mcp\s+server\s+["'`“”]?([a-z0-9][a-z0-9._:/-]{0,119})["'`“”]?/iu,
  /codex\s+mcp\s+login\s+["'`]?([a-z0-9][a-z0-9._:/-]{0,119})["'`]?/iu,
  /orvlet\s+mcp\s+login\s+["'`]?([a-z0-9][a-z0-9._:/-]{0,119})["'`]?/iu,
  /mcp\s+auth(?:entication|orization)?\s+(?:required|needed)\s+for\s+["'`“”]?([a-z0-9][a-z0-9._:/-]{0,119})["'`“”]?/iu,
  /authenticate\s+(?:with\s+)?(?:mcp\s+)?server\s+["'`“”]?([a-z0-9][a-z0-9._:/-]{0,119})["'`“”]?/iu,
  /server\s+["'`“”]([a-z0-9][a-z0-9._:/-]{0,119})["'`“”]\s+(?:requires|needs)\s+(?:oauth|auth|sign[\s-]?in)/iu,
];

function trimTrailingUrlPunctuation(candidate: string): string {
  let out = candidate.trim();
  while (out.length > 0 && /[).,;!?\]}>'"]$/u.test(out)) {
    const last = out[out.length - 1];
    if (last === ")" && (out.match(/\(/gu)?.length ?? 0) >= (out.match(/\)/gu)?.length ?? 0)) {
      break;
    }
    out = out.slice(0, -1);
  }
  return out;
}

export function validateExternalMcpSignInUrl(rawUrl: string): ExternalMcpSignInUrlValidationResult {
  const trimmed = trimTrailingUrlPunctuation(rawUrl);
  if (!trimmed) {
    return { valid: false, reason: "Authorization URL is empty." };
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { valid: false, reason: "Authorization URL exceeds the maximum length." };
  }
  if (CONTROL_OR_SPACE_RE.test(trimmed)) {
    return { valid: false, reason: "Authorization URL contains invalid whitespace or control characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "Authorization URL is malformed." };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: "Authorization URL must not embed credentials." };
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return { valid: false, reason: "Authorization URL is missing a hostname." };
  }

  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (protocol === "https:") {
    return { valid: true, url: parsed.toString(), host: parsed.host, isLoopback };
  }
  if (protocol === "http:" && isLoopback) {
    return { valid: true, url: parsed.toString(), host: parsed.host, isLoopback: true };
  }
  if (protocol === "http:") {
    return {
      valid: false,
      reason: "Insecure http:// authorization URLs are only allowed for localhost or loopback addresses.",
    };
  }
  return {
    valid: false,
    reason: `Unsupported authorization URL scheme (${protocol}). Only https:// or loopback http:// is allowed.`,
  };
}

/** Safe display/log destination containing only protocol + host (never path/query/tokens). */
export function formatExternalMcpSafeDestination(url: string): string | null {
  const validated = validateExternalMcpSignInUrl(url);
  if (!validated.valid || !validated.url) return null;
  const parsed = new URL(validated.url);
  return `${parsed.protocol}//${parsed.host}`;
}

function sanitizeServerName(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^["'`“”]+|["'`“”]+$/gu, "")
    .replace(/\s+/gu, " ")
    .slice(0, MAX_SERVER_NAME_LENGTH);
  if (!cleaned) return null;
  if (/^(?:the|a|an|server|mcp|oauth|auth|url|http|https)$/iu.test(cleaned)) return null;
  return cleaned;
}

function inferServerNameFromToolName(toolName: string | undefined): string | null {
  if (!toolName) return null;
  const doubleUnderscore = /^mcp__([a-z0-9][a-z0-9._-]{0,119})__/iu.exec(toolName.trim());
  if (doubleUnderscore?.[1]) return sanitizeServerName(doubleUnderscore[1]);
  const slashOrColon = /^mcp[:/]([a-z0-9][a-z0-9._-]{0,119})[:/]/iu.exec(toolName.trim());
  if (slashOrColon?.[1]) return sanitizeServerName(slashOrColon[1]);
  return null;
}

function inferAgentKind(
  explicit: ExternalMcpAgentKind | undefined,
  combinedText: string,
  toolName: string | undefined,
): ExternalMcpAgentKind {
  if (explicit) return explicit;
  if (/\bcodex\b/iu.test(combinedText)) return "codex";
  if (/\bclaude(?:\s+code)?\b/iu.test(combinedText) || (toolName && /^mcp__/iu.test(toolName))) {
    return "claude-code";
  }
  if (/\bacp\b/iu.test(combinedText)) return "acp";
  return "generic";
}

function extractServerName(
  input: ExternalMcpSignInDetectionInput,
  combinedText: string,
  authHost: string | undefined,
): string | null {
  const fromStructured = sanitizeServerName(input.structured?.serverName);
  if (fromStructured) return fromStructured;

  for (const pattern of SERVER_NAME_PATTERNS) {
    const match = pattern.exec(combinedText);
    const candidate = sanitizeServerName(match?.[1]);
    if (candidate) return candidate;
  }

  const fromTool = inferServerNameFromToolName(input.toolName);
  if (fromTool) return fromTool;

  if (authHost) {
    return sanitizeServerName(authHost.replace(/:\d+$/u, ""));
  }
  return null;
}

function summarizeReason(
  explicit: string | undefined,
  serverName: string,
  authUrl: string | undefined,
  rejectedUrlReason: string | undefined,
): string {
  const candidate = explicit?.replace(/\s+/gu, " ").trim();
  if (candidate) {
    return candidate.slice(0, MAX_REASON_LENGTH);
  }
  if (rejectedUrlReason && !authUrl) {
    return `MCP server "${serverName}" requested sign-in, but its authorization link was blocked: ${rejectedUrlReason}`.slice(
      0,
      MAX_REASON_LENGTH,
    );
  }
  return `MCP server "${serverName}" requires OAuth sign-in to continue.`.slice(0, MAX_REASON_LENGTH);
}

function extractUrlCandidates(input: ExternalMcpSignInDetectionInput, combinedText: string): string[] {
  const candidates: string[] = [];
  if (input.structured?.authUrl) candidates.push(input.structured.authUrl);
  if (input.structured?.url) candidates.push(input.structured.url);
  for (const match of combinedText.matchAll(RAW_URL_RE)) {
    if (match[0]) candidates.push(match[0]);
  }
  for (const match of combinedText.matchAll(DANGEROUS_SCHEME_RE)) {
    if (match[0]) candidates.push(match[0]);
  }
  return candidates;
}

export function detectExternalMcpSignInPrompt(
  input: ExternalMcpSignInDetectionInput,
): ExternalMcpSignInPrompt | null {
  const parts = [
    input.structured?.reason,
    input.errorCode,
    input.structured?.errorCode,
    input.errorMessage,
    input.text,
    input.outputText,
  ].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
  const combinedText = parts.join("\n");

  const hasStructuredSignal = Boolean(
    input.structured &&
      (input.structured.serverName ||
        input.structured.authUrl ||
        input.structured.url ||
        input.structured.errorCode),
  );
  const hasMcpSignal =
    hasStructuredSignal ||
    MCP_SIGNAL_RE.test(combinedText) ||
    inferServerNameFromToolName(input.toolName) !== null;
  const hasAuthSignal =
    Boolean(input.structured?.authUrl || input.structured?.url) ||
    AUTH_SIGNAL_RE.test(combinedText);

  if (!hasMcpSignal || !hasAuthSignal) {
    return null;
  }

  let validatedUrl: ExternalMcpSignInUrlValidationResult | null = null;
  let rejectedUrlReason: string | undefined;
  for (const rawCandidate of extractUrlCandidates(input, combinedText)) {
    const result = validateExternalMcpSignInUrl(rawCandidate);
    if (result.valid) {
      validatedUrl = result;
      break;
    }
    if (!rejectedUrlReason && result.reason) {
      rejectedUrlReason = result.reason;
    }
  }

  const serverName = extractServerName(input, combinedText, validatedUrl?.host);
  if (!serverName) return null;

  const agentKind = inferAgentKind(input.structured?.agentKind ?? input.agentKind, combinedText, input.toolName);
  const authUrl = validatedUrl?.valid ? validatedUrl.url : undefined;
  const authHost = validatedUrl?.valid ? validatedUrl.host : undefined;
  const fingerprint = `${agentKind}:${serverName.toLowerCase()}:${authUrl ? (formatExternalMcpSafeDestination(authUrl) ?? "url") : "managed"}`;

  return {
    serverName,
    ...(authUrl ? { authUrl } : {}),
    ...(authHost ? { authHost } : {}),
    ...(validatedUrl?.isLoopback ? { isLoopback: true } : {}),
    agentKind,
    reason: summarizeReason(input.structured?.reason, serverName, authUrl, rejectedUrlReason),
    fingerprint,
    ...(rejectedUrlReason && !authUrl ? { rejectedUrlReason } : {}),
  };
}
