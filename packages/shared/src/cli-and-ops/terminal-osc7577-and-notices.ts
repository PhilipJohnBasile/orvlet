// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pi v1.7.0/v1.6.1 `OSC 7577` resume codec + child-env token scrubbing, codemode `models.classify()`
// contract + deterministic normalization, 4-way notice classification/settings migration, and
// `blockedKind` dialog metadata (`#3401`, specs/council-cpu-cli-proof-and-owner-preflight.md).
import { z } from "zod";

export const OSC7577_CODE = 7577;
export const OSC7577_TOKEN_ENV_VAR = "OSC7577_TOKEN";
const ESC = "\u001b";
const BEL = "\u0007";
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f-\u009f]/u;
const SAFE_SEGMENT = /^[A-Za-z0-9_.+/:=-]{1,128}$/u;

export interface Osc7577ResumePayload {
  readonly sessionId: string;
  readonly profile: string;
  readonly toolRestrictions: readonly string[];
  readonly cwd?: string;
  readonly tokenPresent: boolean;
}

function assertSafeTokenValue(label: string, value: string, maxLength = 256): void {
  if (!value || value.length > maxLength || CONTROL_CHAR_REGEX.test(value) || value.includes(";")) {
    throw new Error(`Invalid OSC 7577 ${label}: contains control characters, ';', or exceeds length.`);
  }
}

/**
 * Serializes an `OSC 7577` program-resume escape sequence (`\x1b]7577;...\x1b\\` or `\x07`).
 * Rejects control-character injection and never embeds raw `OSC7577_TOKEN` secret values.
 */
export function serializeOsc7577Resume(
  payload: Osc7577ResumePayload,
  terminator: "st" | "bel" = "st",
): string {
  assertSafeTokenValue("sessionId", payload.sessionId, 128);
  assertSafeTokenValue("profile", payload.profile, 64);
  if (!SAFE_SEGMENT.test(payload.sessionId) || !SAFE_SEGMENT.test(payload.profile)) {
    throw new Error("OSC 7577 sessionId and profile must use safe identifier characters.");
  }
  const fields: string[] = [
    `session=${encodeURIComponent(payload.sessionId)}`,
    `profile=${encodeURIComponent(payload.profile)}`,
    `tokenPresent=${payload.tokenPresent ? "1" : "0"}`,
  ];
  if (payload.toolRestrictions.length > 0) {
    for (const rule of payload.toolRestrictions) {
      assertSafeTokenValue("toolRestriction", rule, 128);
    }
    fields.push(`tools=${payload.toolRestrictions.map((r) => encodeURIComponent(r)).join(",")}`);
  }
  if (payload.cwd !== undefined) {
    assertSafeTokenValue("cwd", payload.cwd, 1024);
    fields.push(`cwd=${encodeURIComponent(payload.cwd)}`);
  }
  const end = terminator === "bel" ? BEL : `${ESC}\\`;
  return `${ESC}]${OSC7577_CODE};${fields.join(";")}${end}`;
}

/**
 * Parses an `OSC 7577` sequence (`\x1b]7577;...\x07` or `\x1b]7577;...\x1b\\`), rejecting
 * control characters, oversized fields, or raw secret token keys.
 */
export function parseOsc7577Resume(sequence: string): Osc7577ResumePayload | null {
  if (typeof sequence !== "string" || sequence.length > 4096) return null;
  const prefix = `${ESC}]${OSC7577_CODE};`;
  if (!sequence.startsWith(prefix)) return null;
  let body: string;
  if (sequence.endsWith(`${ESC}\\`)) {
    body = sequence.slice(prefix.length, -2);
  } else if (sequence.endsWith(BEL)) {
    body = sequence.slice(prefix.length, -1);
  } else {
    return null;
  }
  if (!body || CONTROL_CHAR_REGEX.test(body)) return null;

  const kv = new Map<string, string>();
  for (const part of body.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    const rawValue = part.slice(eq + 1);
    if (key === "token" || key === OSC7577_TOKEN_ENV_VAR) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawValue);
    } catch {
      return null;
    }
    if (CONTROL_CHAR_REGEX.test(decoded)) return null;
    kv.set(key, decoded);
  }

  const sessionId = kv.get("session");
  const profile = kv.get("profile");
  if (!sessionId || !profile || !SAFE_SEGMENT.test(sessionId) || !SAFE_SEGMENT.test(profile)) {
    return null;
  }
  const toolsRaw = kv.get("tools");
  const toolRestrictions = toolsRaw
    ? toolsRaw.split(",").map((entry) => {
        try {
          return decodeURIComponent(entry);
        } catch {
          return "";
        }
      })
    : [];
  if (toolRestrictions.some((entry) => !entry || CONTROL_CHAR_REGEX.test(entry))) return null;

  const cwd = kv.get("cwd");
  if (cwd !== undefined && (!cwd || CONTROL_CHAR_REGEX.test(cwd))) return null;
  const tokenPresent = kv.get("tokenPresent") === "1";

  return {
    sessionId,
    profile,
    toolRestrictions,
    ...(cwd !== undefined ? { cwd } : {}),
    tokenPresent,
  };
}

/** Strips `OSC7577_TOKEN` from child process environment objects before spawn. */
export function scrubOsc7577TokenEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === OSC7577_TOKEN_ENV_VAR || key.toUpperCase() === OSC7577_TOKEN_ENV_VAR) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

export const modelsClassifyRequestSchema = z
  .object({
    text: z.string().min(1).max(32_768),
    labels: z.array(z.string().trim().min(1).max(128)).min(2).max(64),
    model: z.string().trim().min(1).max(200).optional(),
    multiLabel: z.boolean().default(false),
    topK: z.number().int().min(1).max(64).optional(),
  })
  .strict();

export type ModelsClassifyRequest = z.infer<typeof modelsClassifyRequestSchema>;

export const modelsClassifyRawResponseSchema = z
  .object({
    responseId: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(200),
    scores: z.record(z.string().min(1), z.number().finite()),
  })
  .strict();

export type ModelsClassifyRawResponse = z.infer<typeof modelsClassifyRawResponseSchema>;

export interface NormalizedClassifyEntry {
  readonly label: string;
  readonly score: number;
}

export interface NormalizedModelsClassifyResponse {
  readonly responseId: string;
  readonly model: string;
  readonly topLabel: string;
  readonly normalizedScores: readonly NormalizedClassifyEntry[];
}

/** Validates `models.classify()` request/response payloads and deterministically normalizes scores. */
export function validateAndNormalizeClassifyResult(
  rawRequest: unknown,
  rawResponse: unknown,
): NormalizedModelsClassifyResponse {
  const req = modelsClassifyRequestSchema.parse(rawRequest);
  const uniqueLabels = new Set(req.labels);
  if (uniqueLabels.size !== req.labels.length) {
    throw new Error("models.classify() labels must be unique.");
  }
  const resp = modelsClassifyRawResponseSchema.parse(rawResponse);

  const clamped = req.labels.map((label) => {
    const raw = resp.scores[label];
    if (raw === undefined || !Number.isFinite(raw)) {
      throw new Error(`models.classify() response is missing finite score for label '${label}'.`);
    }
    return { label, raw: Math.max(0, raw) };
  });

  let normalized: NormalizedClassifyEntry[];
  if (req.multiLabel) {
    normalized = clamped.map(({ label, raw }) => ({
      label,
      score: Number(Math.min(1, raw).toFixed(6)),
    }));
  } else {
    const sum = clamped.reduce((acc, item) => acc + item.raw, 0);
    normalized = clamped.map(({ label, raw }) => ({
      label,
      score: Number((sum > 0 ? raw / sum : 1 / clamped.length).toFixed(6)),
    }));
  }

  normalized.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.label.localeCompare(b.label)));
  const limited = req.topK !== undefined ? normalized.slice(0, req.topK) : normalized;
  return {
    responseId: resp.responseId,
    model: resp.model,
    topLabel: limited[0]!.label,
    normalizedScores: limited,
  };
}

export const TRANSCRIPT_NOTICE_SEVERITIES = ["info", "warning", "error", "action_required"] as const;
export type TranscriptNoticeSeverity = (typeof TRANSCRIPT_NOTICE_SEVERITIES)[number];

export interface TranscriptNoticeInput {
  readonly code?: string;
  readonly message: string;
  readonly requiresUserAction?: boolean;
  readonly recoverable?: boolean;
  readonly isFatal?: boolean;
}

/** 4-way transcript notice classifier (`info` | `warning` | `error` | `action_required`). */
export function classifyTranscriptNotice(input: TranscriptNoticeInput): TranscriptNoticeSeverity {
  if (input.requiresUserAction) return "action_required";
  if (input.isFatal) return "error";
  const code = (input.code ?? "").toLowerCase();
  const text = input.message.toLowerCase();
  if (
    code.includes("action") ||
    code.includes("approval") ||
    code.includes("auth") ||
    text.includes("action required") ||
    text.includes("approve")
  ) {
    return "action_required";
  }
  if (code.includes("error") || code.includes("fail") || input.recoverable === false) {
    return "error";
  }
  if (
    code.includes("warn") ||
    code.includes("partial") ||
    code.includes("miss") ||
    code.includes("drop") ||
    text.includes("warning") ||
    text.includes("partial")
  ) {
    return "warning";
  }
  return "info";
}

export interface FourWayNoticePreferences {
  readonly cacheMisses: boolean;
  readonly cacheWarming: boolean;
  readonly compactionCosts: boolean;
  readonly reasoningDrops: boolean;
}

/** Migrates legacy combined transcript-notice toggles to the 4 independent settings. */
export function migrateNoticePreferences(legacy: {
  readonly showCacheNotices?: boolean;
  readonly showTranscriptNotices?: boolean;
  readonly cacheMisses?: boolean;
  readonly cacheWarming?: boolean;
  readonly compactionCosts?: boolean;
  readonly reasoningDrops?: boolean;
}): FourWayNoticePreferences {
  const fallbackCache = legacy.showCacheNotices ?? legacy.showTranscriptNotices ?? true;
  const fallbackTranscript = legacy.showTranscriptNotices ?? true;
  return {
    cacheMisses: legacy.cacheMisses ?? fallbackCache,
    cacheWarming: legacy.cacheWarming ?? fallbackCache,
    compactionCosts: legacy.compactionCosts ?? fallbackTranscript,
    reasoningDrops: legacy.reasoningDrops ?? fallbackTranscript,
  };
}

export const BLOCKED_DIALOG_KINDS = [
  "approval",
  "credential",
  "sandbox",
  "network",
  "policy",
  "owner_prerequisite",
  "question",
] as const;
export type BlockedDialogKind = (typeof BLOCKED_DIALOG_KINDS)[number];

/** Pi-style `blockedKind` aliases normalized to canonical kinds on input. */
export const BLOCKED_DIALOG_KIND_ALIASES = {
  permission: "approval",
  login: "credential",
} as const satisfies Record<string, BlockedDialogKind>;

/**
 * Normalizes a `blockedKind` to its canonical form. Canonical kinds pass through
 * unchanged; `permission` maps to `approval` and `login` maps to `credential`.
 * Unknown or non-string values fail closed by throwing.
 */
export function normalizeBlockedKind(input: unknown): BlockedDialogKind {
  if (typeof input === "string" && (input in BLOCKED_DIALOG_KIND_ALIASES)) {
    return BLOCKED_DIALOG_KIND_ALIASES[input as keyof typeof BLOCKED_DIALOG_KIND_ALIASES];
  }
  if (typeof input === "string" && (BLOCKED_DIALOG_KINDS as readonly string[]).includes(input)) {
    return input as BlockedDialogKind;
  }
  throw new Error(`Unknown blockedKind: ${typeof input === "string" ? JSON.stringify(input) : typeof input}`);
}

export const blockedDialogDescriptorSchema = z
  .object({
    blockedKind: z.preprocess(
      (value) => (typeof value === "string" && value in BLOCKED_DIALOG_KIND_ALIASES ? BLOCKED_DIALOG_KIND_ALIASES[value as keyof typeof BLOCKED_DIALOG_KIND_ALIASES] : value),
      z.enum(BLOCKED_DIALOG_KINDS),
    ),
    title: z.string().trim().min(1).max(200),
    detail: z.string().trim().min(1).max(1000),
    dialogId: z.string().trim().min(1).max(128).optional(),
    canRetry: z.boolean().default(true),
  })
  .strict();

export type BlockedDialogDescriptor = z.infer<typeof blockedDialogDescriptorSchema>;

/** Descriptor input: `blockedKind` may be canonical or a Pi-style alias. */
export type BlockedDialogDescriptorInput = Omit<BlockedDialogDescriptor, "blockedKind"> & {
  readonly blockedKind: unknown;
};

export function createBlockedDialogDescriptor(input: BlockedDialogDescriptorInput): BlockedDialogDescriptor {
  return blockedDialogDescriptorSchema.parse(input);
}
