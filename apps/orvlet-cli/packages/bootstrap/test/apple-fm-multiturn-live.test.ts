import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { InMemorySessionEventStore, type SessionEvent, type SessionId } from "@orvlet/contracts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../../adapters/src/model/runner.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.ts";

// Explicit opt-in live macOS 27 hardware benchmark: runs 4 realistic multi-turn repository
// exploration turns with real Read/Grep/Glob tools against the real on-device Apple Foundation
// Models bridge, asserting 0 truncated final answers, 0 stuck Read loops, and real KV cache hits.
test("Apple Foundation 4-turn real-tool repository benchmark completes without truncation or Read loops", {
  skip: process.env.ORVLET_TEST_APPLE_EXTENDED_CONTEXT !== "1",
  timeout: 300_000,
}, async (t) => {
  assert.equal(process.platform, "darwin");
  const helperPath = resolve(
    process.env.ORVLET_FM_TEST_HELPER_PATH
      ?? "packages/desktop/resources/foundation-models/orvlet-foundation-models",
  );

  // 1. Start the real on-device helper on a free loopback port.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => server.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(helperPath, ["--host", "127.0.0.1", "--port", String(address.port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  let helperLog = "";
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`Helper readiness timed out: ${helperLog}`)), 15_000);
    const inspect = (chunk: Buffer) => {
      helperLog += chunk.toString();
      if (helperLog.includes("listening on")) {
        clearTimeout(timer);
        ready();
      }
    };
    child.stdout.on("data", inspect);
    child.stderr.on("data", inspect);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Helper exited ${code}: ${helperLog}`)); });
  });

  const models = await (await fetch(`${origin}/v1/models`)).json();
  const descriptor = models.data.find((item: { id: string }) => item.id === "apple-foundation-model");
  assert.ok(descriptor?.isAvailable, "on-device Apple model must be available");
  const contextWindow = descriptor.contextSize;
  assert.ok(Number.isInteger(contextWindow) && contextWindow > 0);

  // 2. Build a realistic multi-section fixture workspace.
  const tempRoot = await mkdtemp(join(tmpdir(), "orvlet-apple-fm-bench-"));
  const workspace = await realpath(tempRoot);
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  await mkdir(join(workspace, "docs"), { recursive: true });
  await writeFile(
    join(workspace, "README.md"),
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
      "## Security",
      "Tool execution is permission-gated; credentials are never logged or written to transcripts.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workspace, "docs", "guide.md"),
    [
      "# Deployment Guide",
      "",
      "## Build Steps",
      "1. Run `pnpm prepare:helpers` to compile native Swift helpers.",
      "2. Run `pnpm build` to compile shared packages, services, UI, and desktop bundles.",
      "3. Sign with Developer ID and verify via `codesign --verify --deep --strict`.",
      "",
      "## Verification",
      "Run `pnpm typecheck`, `pnpm lint`, and `pnpm architecture:check` before shipping.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workspace, "AGENTS.md"),
    "Keep answers concise and grounded in repository files. Do not invent facts.\n",
    "utf8",
  );

  // 3. Observe every wire request/response to verify latency, token headroom, finish_reason, and KV caching.
  interface WireRecord {
    step: number;
    path: string;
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
    assert.equal(url.origin, origin, "all inference stays on the local helper");
    const started = Date.now();
    const record: WireRecord = { step: wire.length + 1, path: url.pathname, status: 0, durationMs: 0 };
    wire.push(record);
    const response = await fetch(request, init);
    record.status = response.status;
    const isChat = url.pathname.endsWith("/chat/completions");
    const bodyText = isChat && init?.body ? String(init.body) : "";
    const isStream = isChat && bodyText.includes('"stream":true');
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
          const toolCalls = frames
            .flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? frame.choices?.[0]?.message?.tool_calls ?? [])
            .map((tc: { function?: { name?: string; arguments?: string } }) => `${tc.function?.name ?? "?"}(${(tc.function?.arguments ?? "").slice(0, 120)})`);
          const reqBody = bodyText ? JSON.parse(bodyText) : null;
          const lastMsg = reqBody?.messages?.at(-1);
          const lastMsgSummary = lastMsg ? `${lastMsg.role}:${String(typeof lastMsg.content === "string" ? lastMsg.content : JSON.stringify(lastMsg.content)).slice(0, 120).replace(/\n/g, "\\n")}` : "";
          record.finishReason = finish?.choices?.[0]?.finish_reason;
          record.promptTokens = usage?.prompt_tokens;
          record.completionTokens = usage?.completion_tokens;
          record.cachedTokens = usage?.prompt_tokens_details?.cached_tokens;
          process.stdout.write(
            `[Apple FM bench] step ${record.step}: ${record.durationMs}ms | finish=${record.finishReason} | in=${record.promptTokens} (cached=${record.cachedTokens}) out=${record.completionTokens} | reqLast=[${lastMsgSummary}] | calls=[${toolCalls.join("; ")}]\n`,
          );
        })
        .catch(() => undefined),
    );
    return response;
  };

  const configured = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({}),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `${origin}/v1` }),
    }),
  );
  assert.ok(configured.ok);
  const adapter = new AiSdkModelAdapter({
    transport,
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  const model = adapter.createModel({
    providerId: "apple-foundation-models",
    modelId: "apple-foundation-model",
    providerTemplateId: "apple-foundation-models",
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
        reasoningLevel: { values: ["default"], map: "{}" },
      },
    } as never,
    options: { reasoningLevel: "default", maxOutputTokens: 2048 },
  });

  const sessionId = "apple-fm-multiturn-benchmark" as SessionId;
  const eventStore = new InMemorySessionEventStore();
  const runtime = new AgentRuntime(
    sessionId,
    {
      mcp: { enabled: false },
      promptProfile: "minimal",
      workingDirectory: workspace,
      modelSelection: { providerId: "apple-foundation-models", modelId: "apple-foundation-model" },
      modelStreaming: "on",
      compact: { enabled: true },
      permissionMode: "bypassPermissions",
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

  const turnSummaries: Array<{ turn: number; text: string; durationMs: number }> = [];
  for (let index = 0; index < prompts.length; index += 1) {
    const t0 = Date.now();
    const result = await runtime.executeTurn(prompts[index]!);
    const text = (result.response ?? "").trim();
    const durationMs = Date.now() - t0;
    const turnToolEvents = result.events
      .filter((event) => event.type === "tool_result")
      .map((event) => {
        const p = event.payload as { toolName?: string; isError?: boolean; output?: unknown };
        return `${p.toolName ?? "?"}${p.isError ? "(ERR)" : ""}`;
      });
    turnSummaries.push({ turn: index + 1, text, durationMs });
    process.stdout.write(
      `[Apple FM bench] Turn ${index + 1} finished in ${durationMs}ms (${text.length} chars, tools=[${turnToolEvents.join(", ")}])\n`,
    );
    assert.ok(text.length >= 40, `Turn ${index + 1} answer too short (${text.length} chars): ${text}`);
  }

  await Promise.all(observations);
  const capturedEvents: SessionEvent[] = await eventStore.getEvents(sessionId);

  const chatSteps = wire.filter((entry) => entry.path.endsWith("/chat/completions"));
  assert.ok(chatSteps.length >= 4, `expected at least 4 chat steps, got ${chatSteps.length}`);
  assert.ok(
    chatSteps.length <= 16,
    `expected compact tool loop (<= 16 chat steps across 4 turns), got ${chatSteps.length}`,
  );
  for (const step of chatSteps) {
    assert.equal(step.status, 200, `step ${step.step} failed with status ${step.status}`);
    if (step.promptTokens !== undefined && step.completionTokens !== undefined) {
      assert.ok(
        step.promptTokens + step.completionTokens <= contextWindow,
        `step ${step.step} exceeded window: ${step.promptTokens} + ${step.completionTokens} > ${contextWindow}`,
      );
    }
  }

  // Verify the answers are grounded in the actual fixture files (proving Read succeeded end-to-end).
  const combinedAnswers = turnSummaries.map((t) => t.text).join("\n");
  assert.match(combinedAnswers, /packages\/desktop|packages\/services|Electron|SQLite/i, "answers should cite README.md architecture");
  assert.match(combinedAnswers, /macOS\s*27|offline|Developer ID|workspaceIdentity/i, "answers should cite README.md gotchas");
  assert.match(combinedAnswers, /prepare:helpers|codesign|pnpm build/i, "answers should cite docs/guide.md build steps");

  // No turn ended in an unrecovered error or stuck repeated-Read failure loop.
  const turnErrors = capturedEvents.filter((event) => event.type === "turn_error");
  assert.equal(turnErrors.length, 0, `unexpected turn_error events: ${JSON.stringify(turnErrors)}`);
  const failedReads = capturedEvents.filter(
    (event) =>
      event.type === "tool_result" &&
      (event.payload as { toolName?: string; isError?: boolean })?.toolName === "Read" &&
      (event.payload as { isError?: boolean })?.isError === true,
  );
  assert.ok(failedReads.length <= 2, `too many failed Read calls (${failedReads.length})`);

  // Verify the final chat step of the benchmark completed cleanly (not truncated at "length").
  assert.equal(chatSteps.at(-1)?.finishReason, "stop", `final step finishReason was ${chatSteps.at(-1)?.finishReason}`);

  // Verify warm session prefix caching actually fired across the multi-turn session.
  const maxCachedTokens = Math.max(0, ...chatSteps.map((step) => step.cachedTokens ?? 0));
  assert.ok(
    maxCachedTokens > 0,
    `expected warm session KV cache hit (>0 cached_tokens) across 4 turns, observed: ${JSON.stringify(chatSteps)}`,
  );
});
