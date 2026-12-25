// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Loopback-safe browser/renderer test runner for TextGenerators settings (specs/text-generators.md, WS-2E).
 */
import {
  TEXT_GENERATOR_TEST_PROMPT,
  isLoopbackTextGeneratorUrl,
  type TextGeneratorConfig,
} from "@orvlet/shared/text-generators";

export interface TextGeneratorTestResult {
  ok: boolean;
  latencyMs: number;
  reply?: string;
  error?: string;
}

export async function runDefaultTextGeneratorTest(
  config: TextGeneratorConfig,
): Promise<TextGeneratorTestResult> {
  const startedAt = Date.now();
  if (!isLoopbackTextGeneratorUrl(config.baseUrl) && config.apiKeyRef?.trim()) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: "Host secret resolution is required to test remote generators with a secret reference.",
    };
  }
  const base = config.baseUrl.replace(/\/+$/u, "");
  try {
    const isOllama = config.kind === "ollama";
    const url = isOllama
      ? `${base}/api/chat`
      : config.kind === "anthropic"
        ? `${base.endsWith("/v1") ? base : `${base}/v1`}/messages`
        : `${base.endsWith("/v1") ? base : `${base}/v1`}/chat/completions`;
    const body = isOllama
      ? { model: config.model, messages: [{ role: "user", content: TEXT_GENERATOR_TEST_PROMPT }], stream: false }
      : { model: config.model, max_tokens: 32, messages: [{ role: "user", content: TEXT_GENERATOR_TEST_PROMPT }] };
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.kind === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
      },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!response.ok) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: `HTTP ${response.status}` };
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      content?: Array<{ text?: string }>;
      message?: { content?: string };
    };
    const reply =
      data.choices?.[0]?.message?.content?.trim() ??
      data.content?.map((part) => part.text ?? "").join("").trim() ??
      data.message?.content?.trim() ??
      "OK";
    return { ok: true, latencyMs: Date.now() - startedAt, reply };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : "Connection test failed.",
    };
  }
}
