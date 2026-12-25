// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Dedicated lightweight non-agent TextGenerators service (specs/text-generators.md, WS-2E).
 * Routes purpose-bound text tasks (`threadTitle`, `commitMessage`, `prDescription`,
 * `voiceTranscriptCleanup`) directly to configured model HTTP APIs, enforces managed-policy
 * allowlists and offline mode, resolves secrets through Orvlet's secret-reference layer without
 * logging keys, and caches model lists per generator configuration.
 */
import {
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  isTextGeneratorAllowed,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";
import {
  DEFAULT_TEXT_GENERATORS_SETTINGS,
  TEXT_GENERATOR_TEST_PROMPT,
  isLoopbackTextGeneratorUrl,
  redactTextGeneratorConfig,
  textGeneratorConfigSchema,
  type TextGeneratorConfig,
  type TextGeneratorPurpose,
  type TextGeneratorsSettings,
} from "@orvlet/shared/text-generators";
import type { TextGeneratorTestOutcome } from "./textGeneratorContract.js";
import { resolveSecretReference } from "../credential/secretReferences.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  listTextGeneratorModels,
  runTextGeneratorDriver,
  type TextGenerationDriverResult,
  type TextGeneratorFetch,
} from "./textGeneratorDrivers.js";

export interface TextGeneratorRequest {
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export { ITextGeneratorService, type TextGeneratorTestOutcome } from "./textGeneratorContract.js";

export interface TextGeneratorServiceDeps {
  getSettings: () => Promise<TextGeneratorsSettings | undefined> | TextGeneratorsSettings | undefined;
  resolveSecret?: (reference: string) => Promise<string | null>;
  getManagedRequirements?: () =>
    | Promise<ManagedRequirements | null | undefined>
    | ManagedRequirements
    | null
    | undefined;
  isOfflineMode?: () => Promise<boolean> | boolean;
  fetchImpl?: TextGeneratorFetch;
  now?: () => number;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

export interface TextGeneratorPurposeResult extends TextGenerationDriverResult {
  generatorId: string;
  providerKind: TextGeneratorConfig["kind"];
}

export interface TextGeneratorService {
  generate(
    generatorIdOrConfig: string | TextGeneratorConfig,
    request: TextGeneratorRequest,
  ): Promise<TextGenerationDriverResult>;
  generateForPurpose(
    purpose: TextGeneratorPurpose,
    request: TextGeneratorRequest,
  ): Promise<TextGenerationDriverResult>;
  /**
   * Returns the configured and enabled generator for `purpose`, or `null` when the purpose is
   * unassigned or its target generator is missing/disabled.
   */
  resolvePurposeGenerator(purpose: TextGeneratorPurpose): Promise<TextGeneratorConfig | null>;
  /**
   * Runs `generateForPurpose` when an enabled generator is bound to `purpose`; returns `null` when
   * the purpose is not customized so callers fall back transparently to the default model path.
   */
  tryGenerateForPurpose(
    purpose: TextGeneratorPurpose,
    request: TextGeneratorRequest,
  ): Promise<TextGeneratorPurposeResult | null>;
  listModels(
    generatorIdOrConfig: string | TextGeneratorConfig,
    options?: { fresh?: boolean; signal?: AbortSignal },
  ): Promise<string[]>;
  testGenerator(
    config: TextGeneratorConfig,
    options?: { signal?: AbortSignal },
  ): Promise<TextGeneratorTestOutcome>;
  clearModelCache(): void;
}

const QUERY_SOURCE_PURPOSE_MAP: Readonly<Record<string, TextGeneratorPurpose>> = {
  threadTitle: "threadTitle",
  thread_title: "threadTitle",
  session_title_regenerate: "threadTitle",
  session_title_generation: "threadTitle",
  goal_title_generation: "threadTitle",
  commitMessage: "commitMessage",
  commit_message: "commitMessage",
  git_commit_message: "commitMessage",
  git_auto_commit: "commitMessage",
  prDescription: "prDescription",
  pr_description: "prDescription",
  git_pull_request_description: "prDescription",
  voiceTranscriptCleanup: "voiceTranscriptCleanup",
  voice_transcript_cleanup: "voiceTranscriptCleanup",
};

/** Maps a workspace or service `querySource` identifier to its `TextGeneratorPurpose`, or `null`. */
export function resolveTextGeneratorPurposeForQuerySource(
  querySource: string | undefined,
): TextGeneratorPurpose | null {
  if (!querySource) return null;
  return QUERY_SOURCE_PURPOSE_MAP[querySource.trim()] ?? null;
}

/** Converts workspace text-generation params (`prompt` or `messages`) into a `TextGeneratorRequest`. */
export function buildTextGeneratorRequestFromWorkspaceParams(params: {
  prompt?: string;
  messages?: ReadonlyArray<{ role: string; content: string }>;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}): TextGeneratorRequest {
  const systemParts: string[] = [];
  const promptParts: string[] = [];
  if (params.messages && params.messages.length > 0) {
    for (const message of params.messages) {
      const content = message.content.trim();
      if (!content) continue;
      if (message.role === "system") systemParts.push(content);
      else promptParts.push(content);
    }
  }
  if (params.prompt?.trim()) {
    promptParts.push(params.prompt.trim());
  }
  return {
    prompt: promptParts.join("\n\n"),
    ...(systemParts.length > 0 ? { systemPrompt: systemParts.join("\n\n") } : {}),
    ...(params.maxOutputTokens !== undefined ? { maxTokens: params.maxOutputTokens } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  };
}

const DEFAULT_PURPOSE_SYSTEM_PROMPTS: Record<TextGeneratorPurpose, string> = {
  threadTitle:
    "Generate a concise, plain-text thread title (at most 8 words, no quotes or trailing period).",
  commitMessage:
    "Write a concise conventional Git commit message summarizing the provided diff.",
  prDescription:
    "Write a clear, concise pull request summary in Markdown based on the provided changes.",
  voiceTranscriptCleanup:
    "Clean up transcription punctuation and filler words while preserving the speaker's exact meaning.",
};

function cacheKeyFor(config: TextGeneratorConfig): string {
  // Never include the secret reference string itself or any secret material in cache keys.
  return `${config.id}|${config.kind}|${config.baseUrl}|${Boolean(config.apiKeyRef?.trim())}`;
}

export function createTextGeneratorService(deps: TextGeneratorServiceDeps): TextGeneratorService {
  const logger = deps.logger ?? createServiceLogger("text-generators");
  const resolveSecret = deps.resolveSecret ?? resolveSecretReference;
  const now = deps.now ?? Date.now;
  const modelCache = new Map<string, string[]>();

  const loadSettings = async (): Promise<TextGeneratorsSettings> =>
    (await deps.getSettings()) ?? DEFAULT_TEXT_GENERATORS_SETTINGS;

  const resolveConfig = async (
    generatorIdOrConfig: string | TextGeneratorConfig,
  ): Promise<TextGeneratorConfig> => {
    if (typeof generatorIdOrConfig !== "string") {
      return textGeneratorConfigSchema.parse(generatorIdOrConfig);
    }
    const settings = await loadSettings();
    const found = settings.generators.find((entry) => entry.id === generatorIdOrConfig);
    if (!found) {
      throw new Error(`Text generator "${generatorIdOrConfig}" is not configured.`);
    }
    if (!found.enabled) {
      throw new Error(`Text generator "${found.name}" is disabled.`);
    }
    return found;
  };

  const enforcePolicyAndOffline = async (config: TextGeneratorConfig): Promise<void> => {
    const requirements = await deps.getManagedRequirements?.();
    if (
      !isTextGeneratorAllowed(requirements, {
        kind: config.kind,
        id: config.id,
        model: config.model,
      })
    ) {
      logger.warn("Blocked text generator by managed policy", {
        generator: redactTextGeneratorConfig(config),
      });
      throw new Error(MANAGED_REQUIREMENT_BLOCKED_MESSAGE);
    }
    const offline = await deps.isOfflineMode?.();
    if (offline && !isLoopbackTextGeneratorUrl(config.baseUrl)) {
      throw new Error("Offline mode is enabled; only local loopback text generators may run.");
    }
  };

  const resolveApiKey = async (config: TextGeneratorConfig): Promise<string | null> => {
    const ref = config.apiKeyRef?.trim();
    if (!ref) return null;
    const secret = await resolveSecret(ref);
    if (!secret) {
      throw new Error(
        `Could not resolve the API key reference for text generator "${config.name}".`,
      );
    }
    return secret;
  };

  const generate: TextGeneratorService["generate"] = async (generatorIdOrConfig, request) => {
    const config = await resolveConfig(generatorIdOrConfig);
    await enforcePolicyAndOffline(config);
    const apiKey = await resolveApiKey(config);
    logger.info("Running text generator", {
      generator: redactTextGeneratorConfig(config),
    });
    return runTextGeneratorDriver({
      config,
      apiKey,
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      signal: request.signal,
      fetchImpl: deps.fetchImpl,
    });
  };

  const resolvePurposeGenerator: TextGeneratorService["resolvePurposeGenerator"] = async (
    purpose,
  ) => {
    const settings = await loadSettings();
    const generatorId = settings.purposes[purpose]?.trim();
    if (!generatorId) return null;
    const found = settings.generators.find((entry) => entry.id === generatorId);
    if (!found || !found.enabled) return null;
    return found;
  };

  const generateForPurpose: TextGeneratorService["generateForPurpose"] = async (
    purpose,
    request,
  ) => {
    const settings = await loadSettings();
    const generatorId = settings.purposes[purpose]?.trim();
    if (!generatorId) {
      throw new Error(`No text generator is assigned for "${purpose}".`);
    }
    return generate(generatorId, {
      ...request,
      systemPrompt: request.systemPrompt ?? DEFAULT_PURPOSE_SYSTEM_PROMPTS[purpose],
    });
  };

  const tryGenerateForPurpose: TextGeneratorService["tryGenerateForPurpose"] = async (
    purpose,
    request,
  ) => {
    const configured = await resolvePurposeGenerator(purpose);
    if (!configured) return null;
    const result = await generate(configured, {
      ...request,
      systemPrompt: request.systemPrompt ?? DEFAULT_PURPOSE_SYSTEM_PROMPTS[purpose],
    });
    return {
      ...result,
      generatorId: configured.id,
      providerKind: configured.kind,
    };
  };

  const listModels: TextGeneratorService["listModels"] = async (
    generatorIdOrConfig,
    options,
  ) => {
    const config = await resolveConfig(generatorIdOrConfig);
    await enforcePolicyAndOffline(config);
    const key = cacheKeyFor(config);
    if (!options?.fresh) {
      const cached = modelCache.get(key);
      if (cached) return [...cached];
    }
    const apiKey = await resolveApiKey(config);
    const models = await listTextGeneratorModels({
      config,
      apiKey,
      signal: options?.signal,
      fetchImpl: deps.fetchImpl,
    });
    modelCache.set(key, models);
    return [...models];
  };

  const testGenerator: TextGeneratorService["testGenerator"] = async (config, options) => {
    const startedAt = now();
    try {
      const validated = textGeneratorConfigSchema.parse(config);
      const result = await generate(validated, {
        prompt: TEXT_GENERATOR_TEST_PROMPT,
        maxTokens: 32,
        temperature: 0,
        signal: options?.signal,
      });
      return {
        ok: true,
        latencyMs: Math.max(0, now() - startedAt),
        reply: result.text,
        model: result.model,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.max(0, now() - startedAt),
        error: error instanceof Error ? error.message : "Text generator test failed.",
      };
    }
  };

  return {
    generate,
    generateForPurpose,
    resolvePurposeGenerator,
    tryGenerateForPurpose,
    listModels,
    testGenerator,
    clearModelCache: () => modelCache.clear(),
  };
}
