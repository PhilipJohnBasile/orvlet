// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Dedicated lightweight non-agent TextGenerators schema and helpers (specs/text-generators.md, WS-2E).
 * Pure: no I/O or network calls.
 */
import { z } from "zod";

export const TEXT_GENERATOR_KINDS = [
  "openaiCompatible",
  "anthropic",
  "orvletEngine",
  "ollama",
] as const;
export type TextGeneratorKind = (typeof TEXT_GENERATOR_KINDS)[number];

export const TEXT_GENERATOR_PURPOSES = [
  "threadTitle",
  "commitMessage",
  "prDescription",
  "voiceTranscriptCleanup",
] as const;
export type TextGeneratorPurpose = (typeof TEXT_GENERATOR_PURPOSES)[number];

export const TEXT_GENERATOR_TEST_PROMPT = "Reply with OK.";
export const TEXT_GENERATORS_MAX = 24;

export const TEXT_GENERATOR_KIND_LABELS: Record<TextGeneratorKind, string> = {
  openaiCompatible: "OpenAI-compatible",
  anthropic: "Anthropic-compatible",
  orvletEngine: "Local Orvlet Engine",
  ollama: "Local Ollama",
};

export const TEXT_GENERATOR_PURPOSE_LABELS: Record<TextGeneratorPurpose, string> = {
  threadTitle: "Thread titles",
  commitMessage: "Commit messages",
  prDescription: "Pull request descriptions",
  voiceTranscriptCleanup: "Voice transcript cleanup",
};

export const TEXT_GENERATOR_DEFAULT_BASE_URLS: Record<TextGeneratorKind, string> = {
  openaiCompatible: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  orvletEngine: "http://127.0.0.1:11435/v1",
  ollama: "http://127.0.0.1:11434",
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackTextGeneratorUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const textGeneratorBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .superRefine((value, context) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      context.addIssue({ code: "custom", message: "Base URL must be a valid http:// or https:// URL." });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      context.addIssue({ code: "custom", message: "Base URL must use http:// or https://." });
    }
    if (parsed.username || parsed.password) {
      context.addIssue({ code: "custom", message: "Base URL cannot include embedded credentials; use apiKeyRef." });
    }
  });

export const textGeneratorConfigSchema = z
  .object({
    id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u, "Generator id must be alphanumeric with . _ -"),
    name: z.string().trim().min(1).max(80),
    kind: z.enum(TEXT_GENERATOR_KINDS),
    baseUrl: textGeneratorBaseUrlSchema,
    model: z.string().trim().min(1).max(256),
    /** Secret-provider reference (e.g. `op://...`, `cmd://...`, `credential:<id>`). Never logged. */
    apiKeyRef: z.string().trim().max(512).optional(),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
    maxTokens: z.number().int().min(16).max(4_096).optional(),
    temperature: z.number().min(0).max(2).optional(),
  })
  .strict();

export type TextGeneratorConfig = z.infer<typeof textGeneratorConfigSchema>;

export const textGeneratorPurposeBindingsSchema = z
  .object({
    threadTitle: z.string().trim().max(64).optional(),
    commitMessage: z.string().trim().max(64).optional(),
    prDescription: z.string().trim().max(64).optional(),
    voiceTranscriptCleanup: z.string().trim().max(64).optional(),
  })
  .strict();

export type TextGeneratorPurposeBindings = z.infer<typeof textGeneratorPurposeBindingsSchema>;

export const textGeneratorsSettingsSchema = z
  .object({
    generators: z.array(textGeneratorConfigSchema).max(TEXT_GENERATORS_MAX).default([]),
    purposes: textGeneratorPurposeBindingsSchema.default({}),
  })
  .strict();

export type TextGeneratorsSettings = z.infer<typeof textGeneratorsSettingsSchema>;

export const DEFAULT_TEXT_GENERATORS_SETTINGS: TextGeneratorsSettings = Object.freeze({
  generators: [],
  purposes: {},
}) as TextGeneratorsSettings;

export interface RedactedTextGeneratorSummary {
  id: string;
  name: string;
  kind: TextGeneratorKind;
  baseUrl: string;
  model: string;
  hasApiKeyRef: boolean;
  enabled: boolean;
}

/** Safe summary for logs and diagnostics: never exposes `apiKeyRef` or secret values. */
export function redactTextGeneratorConfig(config: TextGeneratorConfig): RedactedTextGeneratorSummary {
  return {
    id: config.id,
    name: config.name,
    kind: config.kind,
    baseUrl: config.baseUrl,
    model: config.model,
    hasApiKeyRef: Boolean(config.apiKeyRef?.trim()),
    enabled: config.enabled,
  };
}
