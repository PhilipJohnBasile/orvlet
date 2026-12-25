import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { InMemorySessionEventStore, type SessionEvent, type SessionId } from "@orvlet/contracts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { AiSdkModelAdapter } from "../../adapters/src/model/runner.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.ts";

// Opt-in live Orvlet Engine (MLX / GGUF) small-window parity benchmark:
//   ORVLET_TEST_ENGINE_SMALL_WINDOW_MODEL="Qwen3-1.7B-4bit" \
//   ORVLET_ENGINE_TEST_MODELS_DIRECTORY="/Volumes/ExternalModels/Models" \
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/orvlet-engine-small-window-live.test.ts
const requestedModel = process.env.ORVLET_TEST_ENGINE_SMALL_WINDOW_MODEL?.trim();
const modelsDirectory = process.env.ORVLET_ENGINE_TEST_MODELS_DIRECTORY?.trim();
const engineExecutable = resolve(
  process.env.ORVLET_ENGINE_EXECUTABLE
    ?? "packages/desktop/resources/orvlet-engine/orvlet-engine",
);

const skipReason =
  !requestedModel
    ? "set ORVLET_TEST_ENGINE_SMALL_WINDOW_MODEL to run the live Orvlet Engine 8K parity benchmark"
    : !existsSync(engineExecutable)
      ? `no orvlet-engine binary at ${engineExecutable}`
      : false;

test("Orvlet Engine 4-turn 8K real-tool repository benchmark completes cleanly with KV cache reuse", {
  skip: skipReason,
  timeout: 300_000,
}, async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "orvlet-engine-8k-bench-"));
  const workspace = await realpath(join(tempRoot, "workspace").replace(/\/workspace$/, ""));
  const workDir = join(workspace, "project");
  const stateDir = join(workspace, "engine-state");
  await mkdir(join(workDir, "docs"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  await writeFile(
    join(workDir, "README.md"),
    [
      "# Harbor Workbench",
      "",
      "## Overview",
      "Harbor Workbench is a local-first desktop app for macOS 27 and Linux built with Electron, TypeScript, and a Rust indexing engine.",
      "Every workspace keeps its own SQLite state locally without cloud accounts or telemetry.",
      "",
      "## Architecture",
      "- `packages/desktop`: Electron main process, native menus, and window lifecycle.",
      "- `packages/services`: Local Host services, model provider registry, and workspace routing.",
      "- `packages/ui`: React workbench interface talking to services strictly via hooks.",
      "- `packages/core`: Agent runtime, bounded compaction, and tool execution.",
      "",
      "## Edge Cases & Gotchas",
      "1. macOS 27 minimum: on-device Apple Foundation Models require macOS 27.0 on Apple Silicon.",
      "2. Offline mode: enabling Work offline blocks all remote endpoints and cloud model fallbacks.",
      "3. Remote identity: workspace identity uses `workspaceIdentity || workspacePath`, never path alone.",
      "4. Signing: packaged macOS builds must sign both the app bundle and helper binaries with Developer ID.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workDir, "docs", "guide.md"),
    [
      "# Deployment Guide",
      "",
      "## Build Steps",
      "1. Run `pnpm prepare:helpers` to compile native Swift helpers.",
      "2. Run `pnpm build` to compile shared packages, services, UI, and desktop bundles.",
      "3. Sign with Developer ID and verify via `codesign --verify --deep --strict`.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workDir, "AGENTS.md"),
    "Keep answers concise and grounded in repository files. Do not invent facts.\n",
    "utf8",
  );

  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    logger: {
      info: () => {},
      warn: (msg: string, meta?: unknown) => process.stderr.write(`[orvlet-engine warn] ${msg} ${meta ? JSON.stringify(meta) : ""}\n`),
    },
    startTimeoutMs: 30_000,
    engineOptions: {
      home: process.env.ORVLET_ENGINE_TEST_MODEL_HOME ?? process.env.HOME ?? workspace,
      stateDirectory: stateDir,
      promptReuse: true,
      idleUnloadSeconds: 0,
      ...(modelsDirectory ? { modelsDirectory } : {}),
    },
  });
  t.after(() => engine.stop().catch(() => undefined));

  const listedModels = (await engine.request("listModels")) as Array<{ id: string }>;
  const availableIds = listedModels.map((entry) => entry.id);
  const matchedModelId =
    availableIds.find((id) => id === requestedModel) ??
    availableIds.find((id) => id.toLowerCase().includes(requestedModel!.toLowerCase()));
  assert.ok(
    matchedModelId,
    `Could not find model matching "${requestedModel}" in Orvlet Engine (${availableIds.slice(0, 12).join(", ")})`,
  );
  process.stdout.write(`[Orvlet Engine 8K bench] Loading model: ${matchedModelId}\n`);
  await engine.request("load", { model: matchedModelId }, { timeoutMs: 300_000 });
  const engineBaseUrl = `http://127.0.0.1:${engine.port}/v1`;

  const contextWindow = 8_192;
  interface WireRecord {
    step: number;
    status: number;
    durationMs: number;
    finishReason?: string;
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
  }
  const wire: WireRecord[] = [];
  const observations: Promise<void>[] = [];
  const transport: typeof fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    const started = Date.now();
    const record: WireRecord = { step: wire.length + 1, status: 0, durationMs: 0 };
    wire.push(record);
    const response = await fetch(request, init);
    record.status = response.status;
    const isChat = url.pathname.endsWith("/chat/completions");
    const isStream = isChat && Boolean(init?.body && String(init.body).includes('"stream":true'));
    observations.push(
      response
        .clone()
        .text()
        .then((text) => {
          record.durationMs = Date.now() - started;
          if (!isChat || response.status !== 200) return;
          const frames = isStream
            ? text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
            : [JSON.parse(text)];
          const finish = frames.findLast((frame) => frame.choices?.[0]?.finish_reason != null);
          const usage = frames.findLast((frame) => frame.usage != null)?.usage;
          record.finishReason = finish?.choices?.[0]?.finish_reason;
          record.promptTokens = usage?.prompt_tokens;
          record.completionTokens = usage?.completion_tokens;
          record.cachedTokens = usage?.prompt_tokens_details?.cached_tokens;
          process.stdout.write(
            `[Orvlet Engine 8K bench] step ${record.step}: ${record.durationMs}ms | finish=${record.finishReason} | in=${record.promptTokens} (cached=${record.cachedTokens}) out=${record.completionTokens}\n`,
          );
        })
        .catch(() => undefined),
    );
    return response;
  };

  const configured = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: token }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: engineBaseUrl }),
    }),
  );
  assert.ok(configured.ok);
  const adapter = new AiSdkModelAdapter({
    transport,
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  const model = adapter.createModel({
    providerId: "orvlet-engine",
    modelId: matchedModelId,
    providerTemplateId: "orvlet-engine",
    providerConfig: configured.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        maxOutputTokens: { max: 2048, map: '{"max_completion_tokens": maxOutputTokens}' },
        reasoningLevel: { values: ["disabled"], map: '{"enable_thinking": false}' },
      },
    } as never,
    options: { reasoningLevel: "disabled", maxOutputTokens: 2048 },
  });

  const sessionId = "orvlet-engine-8k-benchmark" as SessionId;
  const eventStore = new InMemorySessionEventStore();
  const runtime = new AgentRuntime(
    sessionId,
    {
      mcp: { enabled: false },
      promptProfile: "minimal",
      workingDirectory: workDir,
      modelSelection: { providerId: "orvlet-engine", modelId: matchedModelId },
      modelStreaming: "on",
      compact: { enabled: true },
      allowedTools: ["Read", "Grep", "Glob"],
    } as never,
    {
      eventStore,
      fileSystemPort: new NodeFileSystemAdapter(),
      modelFactory: () => model,
      permissionBroker: {
        unattended: true,
        requestPermission: async (request) => ({
          decision: ["Read", "Grep", "Glob"].includes(request.toolName) ? "allow" : "deny",
          reason: ["Read", "Grep", "Glob"].includes(request.toolName)
            ? "Read-only benchmark workspace access"
            : `Denied ${request.toolName} in read-only benchmark`,
          resolvedAt: new Date(),
        }),
      },
    },
  );
  t.after(() => runtime.beginShutdown());

  const prompts = [
    "Explain how Harbor Workbench is organized, starting from README.md.",
    "What are the main edge cases or gotchas listed in README.md?",
    "Read docs/guide.md and list the build steps.",
    "Give a concise 3-bullet recap combining the architecture, gotchas, and build steps.",
  ];

  const turnTexts: string[] = [];
  for (let index = 0; index < prompts.length; index += 1) {
    const t0 = Date.now();
    const result = await runtime.executeTurn(prompts[index]!);
    const text = (result.response ?? "").trim();
    turnTexts.push(text);
    process.stdout.write(`[Orvlet Engine 8K bench] Turn ${index + 1} finished in ${Date.now() - t0}ms (${text.length} chars)\n`);
    assert.ok(text.length >= 40, `Turn ${index + 1} answer too short (${text.length} chars): ${text}`);
  }

  await Promise.all(observations);
  const capturedEvents: SessionEvent[] = await eventStore.getEvents(sessionId);
  const turnErrors = capturedEvents.filter((event) => event.type === "turn_error");
  assert.equal(turnErrors.length, 0, `unexpected turn_error events: ${JSON.stringify(turnErrors)}`);

  const chatSteps = wire.filter((entry) => entry.status === 200 && entry.promptTokens !== undefined);
  assert.ok(chatSteps.length >= 4, `expected at least 4 completed chat steps, got ${chatSteps.length}`);
  assert.ok(chatSteps.length <= 16, `expected compact tool loop (<= 16 steps), got ${chatSteps.length}`);
  for (const step of chatSteps) {
    assert.ok(
      (step.promptTokens ?? 0) + (step.completionTokens ?? 0) <= contextWindow,
      `step ${step.step} exceeded 8K window: ${step.promptTokens} + ${step.completionTokens}`,
    );
  }
  assert.equal(chatSteps.at(-1)?.finishReason, "stop");

  const combined = turnTexts.join("\n");
  assert.match(combined, /packages\/desktop|packages\/services|Electron|SQLite/i, "answers should cite README.md architecture");
  assert.match(combined, /macOS\s*27|offline|Developer ID|workspaceIdentity/i, "answers should cite README.md gotchas");
  assert.match(combined, /prepare:helpers|codesign|pnpm build/i, "answers should cite docs/guide.md build steps");

  const maxCached = Math.max(0, ...chatSteps.map((step) => step.cachedTokens ?? 0));
  assert.ok(maxCached > 0, `expected Orvlet Engine KV cache hits (>0 cached_tokens), observed: ${JSON.stringify(chatSteps)}`);
});
