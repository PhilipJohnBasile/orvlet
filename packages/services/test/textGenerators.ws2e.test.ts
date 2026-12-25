// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/textGenerators.ws2e.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ManagedRequirements } from "@orvlet/shared/managed-requirements";
import {
  TEXT_GENERATOR_TEST_PROMPT,
  type TextGeneratorConfig,
  type TextGeneratorsSettings,
} from "@orvlet/shared/text-generators";
import {
  buildTextGeneratorRequestFromWorkspaceParams,
  createTextGeneratorService,
  resolveTextGeneratorPurposeForQuerySource,
  type TextGeneratorFetch,
} from "@orvlet/services/text-generation/textGeneratorService";
import { createDictationSessionRouter } from "@orvlet/services/local-speech/dictationSessionRouter";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("drives OpenAI-compatible, Anthropic, Orvlet Engine, and Ollama endpoints with redirect:error and zero key logging", async () => {
  const seenCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const loggedPayloads: string[] = [];
  const secretValue = "sk-super-secret-value-999";

  const fetchImpl: TextGeneratorFetch = async (input, init) => {
    const url = String(input);
    seenCalls.push({ url, init });
    assert.equal(init?.redirect, "error");
    if (url.endsWith("/chat/completions")) {
      return jsonResponse({
        model: "gpt-4o-mini",
        choices: [{ message: { content: "OK" } }],
        usage: { prompt_tokens: 4, completion_tokens: 1 },
      });
    }
    if (url.endsWith("/v1/messages")) {
      return jsonResponse({
        model: "claude-haiku-4",
        content: [{ type: "text", text: "Fix auth redirect loop" }],
        usage: { input_tokens: 12, output_tokens: 5 },
      });
    }
    if (url.endsWith("/api/chat")) {
      return jsonResponse({
        model: "qwen2.5:3b",
        message: { content: "Cleaned transcript." },
        prompt_eval_count: 8,
        eval_count: 3,
      });
    }
    if (url.endsWith("/api/tags")) {
      return jsonResponse({ models: [{ name: "qwen2.5:3b" }, { name: "llama3.2:3b" }] });
    }
    return jsonResponse({ error: "unexpected" }, 404);
  };

  const settings: TextGeneratorsSettings = {
    generators: [
      {
        id: "openai-fast",
        name: "OpenAI Fast",
        kind: "openaiCompatible",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        apiKeyRef: "op://Work/OpenAI/key",
        enabled: true,
      },
      {
        id: "claude-title",
        name: "Claude Haiku",
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: "claude-haiku-4",
        apiKeyRef: "cmd://vault/anthropic",
        enabled: true,
      },
      {
        id: "engine-local",
        name: "Orvlet Engine",
        kind: "orvletEngine",
        baseUrl: "http://127.0.0.1:11435/v1",
        model: "local-small",
        enabled: true,
      },
      {
        id: "ollama-local",
        name: "Local Ollama",
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen2.5:3b",
        enabled: true,
      },
    ],
    purposes: {
      threadTitle: "claude-title",
      voiceTranscriptCleanup: "ollama-local",
    },
  };

  const service = createTextGeneratorService({
    getSettings: () => settings,
    resolveSecret: async (ref) => (ref.startsWith("op://") || ref.startsWith("cmd://") ? secretValue : null),
    fetchImpl,
    logger: {
      info: (message, meta) => loggedPayloads.push(JSON.stringify({ message, meta })),
      warn: (message, meta) => loggedPayloads.push(JSON.stringify({ message, meta })),
    },
  });

  // Live test sends exact "Reply with OK."
  const tested = await service.testGenerator(settings.generators[0]!);
  assert.equal(tested.ok, true);
  assert.equal(tested.reply, "OK");
  assert.equal(
    JSON.parse(String(seenCalls[0]?.init?.body)).messages[0].content,
    TEXT_GENERATOR_TEST_PROMPT,
  );
  const firstHeaders = seenCalls[0]?.init?.headers as Record<string, string> | undefined;
  assert.equal(firstHeaders?.Authorization, `Bearer ${secretValue}`);

  // Purpose routing for threadTitle (Anthropic) and voiceTranscriptCleanup (Ollama)
  const title = await service.generateForPurpose("threadTitle", { prompt: "Fix login redirect" });
  assert.equal(title.text, "Fix auth redirect loop");
  const cleaned = await service.generateForPurpose("voiceTranscriptCleanup", {
    prompt: "uh clean this up",
  });
  assert.equal(cleaned.text, "Cleaned transcript.");

  // Orvlet Engine local driver
  const localEngine = await service.generate("engine-local", { prompt: "Summarize diff" });
  assert.equal(localEngine.text, "OK");

  // Model list caching per generator config
  const models1 = await service.listModels("ollama-local");
  const models2 = await service.listModels("ollama-local");
  assert.deepEqual(models1, ["qwen2.5:3b", "llama3.2:3b"]);
  assert.deepEqual(models2, models1);
  assert.equal(
    seenCalls.filter((call) => call.url.endsWith("/api/tags")).length,
    1,
    "second listModels call must use cache",
  );

  // Credentials and secret references must never appear in logs
  for (const line of loggedPayloads) {
    assert.ok(!line.includes(secretValue), "secret value leaked into logs");
    assert.ok(!line.includes("op://Work/OpenAI/key"), "secret ref leaked into logs");
  }
});

test("enforces managed-policy provider/model allowlists and offline mode before resolving secrets or calling HTTP", async () => {
  let fetchCalled = 0;
  let secretCalled = 0;

  const remoteGen: TextGeneratorConfig = {
    id: "openai-fast",
    name: "OpenAI Fast",
    kind: "openaiCompatible",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKeyRef: "op://Work/OpenAI/key",
    enabled: true,
  };
  const localGen: TextGeneratorConfig = {
    id: "ollama-local",
    name: "Ollama Local",
    kind: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen2.5:3b",
    enabled: true,
  };

  let requirements: ManagedRequirements | null = {
    version: 1,
    allowedTextGeneratorProviders: ["ollama"],
    allowedTextGeneratorModels: ["qwen2.5:3b"],
  };
  let offline = false;

  const service = createTextGeneratorService({
    getSettings: () => ({ generators: [remoteGen, localGen], purposes: {} }),
    getManagedRequirements: () => requirements,
    isOfflineMode: () => offline,
    resolveSecret: async () => {
      secretCalled += 1;
      return "should-not-resolve";
    },
    fetchImpl: async () => {
      fetchCalled += 1;
      return jsonResponse({ message: { content: "OK" } });
    },
  });

  // Blocked by allowedTextGeneratorProviders
  await assert.rejects(
    () => service.generate("openai-fast", { prompt: "Hi" }),
    /Not allowed by your administrator/u,
  );
  assert.equal(secretCalled, 0);
  assert.equal(fetchCalled, 0);

  // Blocked by allowedTextGeneratorModels
  requirements = { version: 1, allowedTextGeneratorModels: ["other-model"] };
  await assert.rejects(
    () => service.generate("ollama-local", { prompt: "Hi" }),
    /Not allowed by your administrator/u,
  );

  // Offline mode blocks remote URL but permits loopback Ollama
  requirements = null;
  offline = true;
  await assert.rejects(
    () => service.generate("openai-fast", { prompt: "Hi" }),
    /Offline mode is enabled/u,
  );
  assert.equal(secretCalled, 0);
  const localResult = await service.generate("ollama-local", { prompt: "Hi" });
  assert.equal(localResult.text, "OK");
  assert.equal(fetchCalled, 1);
});

test("routes configured purpose bindings (threadTitle, commitMessage, prDescription, voiceTranscriptCleanup) through textGeneratorService and falls back when unassigned", async () => {
  assert.equal(resolveTextGeneratorPurposeForQuerySource("session_title_regenerate"), "threadTitle");
  assert.equal(resolveTextGeneratorPurposeForQuerySource("git_commit_message"), "commitMessage");
  assert.equal(resolveTextGeneratorPurposeForQuerySource("git_auto_commit"), "commitMessage");
  assert.equal(resolveTextGeneratorPurposeForQuerySource("git_pull_request_description"), "prDescription");
  assert.equal(resolveTextGeneratorPurposeForQuerySource("voice_transcript_cleanup"), "voiceTranscriptCleanup");
  assert.equal(resolveTextGeneratorPurposeForQuerySource("doctor_repair_analysis"), null);

  const builtRequest = buildTextGeneratorRequestFromWorkspaceParams({
    messages: [
      { role: "system", content: "Write a short title." },
      { role: "user", content: "Conversation about settings wiring." },
    ],
    maxOutputTokens: 120,
  });
  assert.equal(builtRequest.systemPrompt, "Write a short title.");
  assert.equal(builtRequest.prompt, "Conversation about settings wiring.");
  assert.equal(builtRequest.maxTokens, 120);

  let currentSettings: TextGeneratorsSettings = {
    generators: [
      {
        id: "local-ollama",
        name: "Local Ollama",
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen2.5:3b",
        enabled: true,
      },
    ],
    purposes: {
      threadTitle: "local-ollama",
      commitMessage: "local-ollama",
      prDescription: "local-ollama",
      voiceTranscriptCleanup: "local-ollama",
    },
  };

  const service = createTextGeneratorService({
    getSettings: () => currentSettings,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userPrompt = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
      return jsonResponse({
        model: "qwen2.5:3b",
        message: { content: `generated:${userPrompt}` },
      });
    },
  });

  // All 4 configured purposes route through textGeneratorService
  const titleOut = await service.tryGenerateForPurpose("threadTitle", { prompt: "title-input" });
  assert.equal(titleOut?.text, "generated:title-input");

  const commitOut = await service.tryGenerateForPurpose("commitMessage", { prompt: "commit-input" });
  assert.equal(commitOut?.text, "generated:commit-input");

  const prOut = await service.tryGenerateForPurpose("prDescription", { prompt: "pr-input" });
  assert.equal(prOut?.text, "generated:pr-input");

  const router = createDictationSessionRouter({ textGeneratorService: service });
  router.startSession({ sessionId: "dict-1", origin: { kind: "task", taskId: "task-1" } });
  const routed = await router.routeTranscript({
    sessionId: "dict-1",
    text: "um fix the settings consumer",
    isFinal: true,
  });
  assert.equal(routed?.text, "generated:um fix the settings consumer");

  // Unassigned purposes return null so callers fall back transparently to the default model path
  currentSettings = {
    ...currentSettings,
    purposes: {},
  };
  assert.equal(await service.tryGenerateForPurpose("threadTitle", { prompt: "title-input" }), null);
  assert.equal(await service.tryGenerateForPurpose("commitMessage", { prompt: "commit-input" }), null);
  assert.equal(await service.tryGenerateForPurpose("prDescription", { prompt: "pr-input" }), null);
  const fallbackRouted = await router.routeTranscript({
    sessionId: "dict-1",
    text: "raw spoken text",
    isFinal: true,
  });
  assert.equal(fallbackRouted?.text, "raw spoken text");
});
