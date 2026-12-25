import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { SessionEvent, SessionId } from "@orvlet/contracts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import { AiSdkModelAdapter } from "../../adapters/src/model/runner.ts";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.ts";
import { autoCompactIfNeeded } from "../../core/src/runtime/methods/compact.ts";
import { estimateMessageTokens } from "../../core/src/compact/manual.ts";

// Explicit opt-in: this scenario invokes the real on-device Apple model and owns its helper.
test("Apple Foundation continues beyond its native window through bounded compaction", {
  skip: process.env.ORVLET_TEST_APPLE_EXTENDED_CONTEXT !== "1",
  timeout: 300_000,
}, async (t) => {
  assert.equal(process.platform, "darwin");
  const helperPath = resolve(process.env.ORVLET_FM_TEST_HELPER_PATH
    ?? "packages/desktop/resources/foundation-models/orvlet-foundation-models");
  const server = createServer();
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => server.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(helperPath, ["--host", "127.0.0.1", "--port", String(address.port)], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
  });
  let helperLog = "";
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`Helper readiness timed out: ${helperLog}`)), 15_000);
    const inspect = (chunk: Buffer) => {
      helperLog += chunk.toString();
      if (helperLog.includes("listening on")) { clearTimeout(timer); ready(); }
    };
    child.stdout.on("data", inspect); child.stderr.on("data", inspect);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Helper exited ${code}: ${helperLog}`)); });
  });
  const models = await (await fetch(`${origin}/v1/models`)).json();
  const descriptor = models.data.find((item: { id: string }) => item.id === "apple-foundation-model");
  assert.ok(descriptor?.isAvailable, "on-device Apple model must be available");
  const window = descriptor.contextSize;
  assert.ok(Number.isInteger(window) && window > 0);
  const facts = [
    "Project Aurora uses the color indigo.", "Project Birch uses the color coral.",
    "Project Cedar uses the color amber.", "Project Dahlia uses the color violet.",
    "Project Elm uses the color teal.", "Project Fern uses the color silver.",
  ];
  const entries = facts.flatMap((fact, index) => [
    { message: { role: "user" as const, content: `Keep this project decision for later: ${fact}\n`
      + `Planning record ${index}: ordinary layout, typography, spacing and readability were discussed. `.repeat(200) } },
    { message: { role: "assistant" as const, content: `I recorded the decision. ${fact}` } },
  ]);
  const originals = structuredClone(entries);
  const followup = { message: { role: "user" as const, content:
    "List the chosen color for Aurora, Birch, Cedar, Dahlia, Elm and Fern from our earlier decisions." } };
  const baseline = await fetch(`${origin}/v1/chat/completions`, { method: "POST",
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model: "apple-foundation-model", messages: entries.map((entry) => entry.message), max_tokens: 128 }),
  });
  const baselineBody = await baseline.text();
  assert.ok(baseline.status >= 400 && /context|tokens.*accepts/iu.test(baselineBody),
    `the identical history must exceed the native window: ${baseline.status} ${baselineBody.slice(0, 250)}`);

  const startedAt = Date.now();
  const wire: Array<{ model: string; maxTokens: number; estimatedInput: number; startedMs: number;
    status?: number; completedMs?: number; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } }> = [];
  const observations: Promise<void>[] = [];
  const transport: typeof fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    assert.equal(url.origin, origin, "all inference stays at the owned loopback helper");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "apple-foundation-model", "only the selected on-device model is used");
    assert.equal(body.tools?.length ?? 0, 0);
    wire.push({ model: body.model, maxTokens: body.max_tokens, estimatedInput: estimateMessageTokens(body.messages), startedMs: Date.now() - startedAt });
    process.stdout.write(`Apple request ${wire.length}: ${wire.at(-1)!.estimatedInput} estimated input tokens, ${body.max_tokens} maximum output, ${Date.now() - startedAt} ms\n`);
    const entry = wire.at(-1)!;
    const response = await fetch(request, init);
    entry.status = response.status;
    observations.push(response.clone().text().then((text) => {
      const frames = body.stream ? text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6))) : [JSON.parse(text)];
      entry.usage = frames.findLast((frame) => frame.usage)?.usage;
      entry.completedMs = Date.now() - startedAt;
    }).catch(() => {}));
    return response;
  };
  const configured = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal",
    access: new ApiKeyAccessConfig({}), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `${origin}/v1` }),
  }));
  assert.ok(configured.ok);
  const adapter = new AiSdkModelAdapter({ transport, env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const model = adapter.createModel({ providerId: "apple-foundation-models", modelId: "apple-foundation-model",
    providerTemplateId: "apple-foundation-models", providerConfig: configured.config,
    modelConfig: { enabled: true, properties: { contextWindow: window, inputFormat: { supportsText: true },
      outputFormat: { supportsText: true }, supportsToolCall: false, supportsMidConversationSystem: false },
    optionSpecs: { maxOutputTokens: { max: 2048, map: '{"max_tokens": maxOutputTokens}' },
      reasoningLevel: { values: ["default"], map: "{}" } } } as never,
    options: { reasoningLevel: "default", maxOutputTokens: 512 },
  });
  const events: SessionEvent[] = [];
  const runtime = new AgentRuntime("apple-extended-context-qualification" as SessionId,
    { mcp: { enabled: false }, promptProfile: "full", workingDirectory: "/tmp", compact: { enabled: true } } as never,
    { eventStore: { append: async (event: SessionEvent) => {
      if (event.type !== "model_request") process.stdout.write(`Apple event ${event.type}: ${JSON.stringify(event.payload).slice(0, 250)}\n`);
      return event;
    } } as never });
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  internal.messageHistory.addEntries([...entries, followup]);
  const state = { entries: internal.messageHistory.borrowReadOnlyRuntimeEntries() };
  let outcome = "interrupted";
  let compactRequests = 0;
  let answer = "";
  t.after(async () => {
    await Promise.all(observations);
    const receipt = { helperSha256: createHash("sha256").update(await readFile(helperPath)).digest("hex"),
      modelId: descriptor.id, contextSize: window, baselineStatus: baseline.status, baselineBody,
      estimatedHistoryTokens: estimateMessageTokens(entries.map((entry) => entry.message)),
      outcome, durationMs: Date.now() - startedAt, compactRequests, wire,
      compacted: state.entries.map((entry) => entry.message).filter(Boolean), answer, events, helperLog };
    if (process.env.ORVLET_APPLE_CONTEXT_RECEIPT) await writeFile(process.env.ORVLET_APPLE_CONTEXT_RECEIPT, JSON.stringify(receipt, null, 2));
  });
  outcome = await autoCompactIfNeeded.call(internal, internal.rootTraceContext, events, AbortSignal.timeout(240_000),
    { model, turnRequestState: state, rapidRefill: { shouldBlock: false } } as never);
  compactRequests = wire.length;
  const compacted = state.entries.map((entry) => entry.message).filter(Boolean);
  if (outcome === "compacted") {
    const result = await model.generateText({ messages: compacted as never, tools: [],
      options: { maxOutputTokens: 512 }, abortSignal: AbortSignal.timeout(60_000) });
    answer = result.text;
  }
  assert.equal(outcome, "compacted");
  assert.ok(compactRequests > 2, "sections and a final reduction actually run");
  assert.equal(events.filter((event) => event.type === "compact_boundary").length, 1);
  assert.deepEqual(entries, originals);
  assert.ok(JSON.stringify(compacted).includes(followup.message.content));
  await Promise.all(observations);
  for (const request of wire.filter((entry) => entry.status === 200)) {
    assert.ok(request.usage && request.usage.prompt_tokens + request.usage.completion_tokens <= window,
      "native token counts for every completed request stay inside the model window");
  }
  for (const [project, color] of [["Aurora", "indigo"], ["Birch", "coral"], ["Cedar", "amber"],
    ["Dahlia", "violet"], ["Elm", "teal"], ["Fern", "silver"]]) {
    assert.match(answer, new RegExp(`${project}[^\\n]*${color}`, "iu"));
  }
});
