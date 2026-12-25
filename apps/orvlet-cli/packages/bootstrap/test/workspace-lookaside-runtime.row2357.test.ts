// Run through lane.sh build: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workspace-lookaside-runtime.row2357.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateText } from "ai";
import { createWorkspaceLookasideSupplier } from "../src/app/workspace-lookaside.ts";
import { AiSdkModelExecution } from "../../adapters/src/model/model-execution.ts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "@orvlet/shared/orvlet-engine";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../../../../../packages/provider/src/index.ts";
import { WorkspaceLookasideOwner } from "@orvlet/shared/node/workspace-lookaside-owner";

async function fixture(run: (home: string, workspace: string, settingsFile: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-lookaside-production-"));
  const workspace = join(home, "project");
  const settingsFile = join(home, ".orvlet", "v2", "setting.json");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(workspace);
  try { await run(home, workspace, settingsFile); } finally { await rm(home, { recursive: true, force: true }); }
}
function saveGrant(file: string, workspace: string, epoch: string, enabled = true) {
  return writeFile(file, JSON.stringify({ workspaceLookaside: { [workspace]: {
    workspacePath: workspace, enabled, consentEpoch: epoch, approvedText: enabled ? ["explicit approved fixture"] : [],
  } } }), { mode: 0o600 });
}

test("production supplier -> HTTP preparation -> real SQLite worker -> SDK request; revoke and revision partition", async () => fixture(async (home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "epoch-1");
  const supplier = createWorkspaceLookasideSupplier({ env: { HOME: home }, workspacePath: workspace, remote: false });
  const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "fixture" }), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL }) }));
  assert.equal(registry.ok, true); if (!registry.ok) return;
  let revision = "revision-A"; let prepares = 0; let chats = 0; let wire: Record<string, any> = {}; let preparedBody: any; let preparationHeaders: Headers; let preparationRedirect: string | undefined;
  const execution = new AiSdkModelExecution({ env: {}, workspaceLookaside: supplier }, { transport: async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/v1/lookaside/prepare")) {
      prepares++;
      preparedBody = body; preparationHeaders = new Headers(init?.headers); preparationRedirect = init?.redirect;
      return Response.json({ model: "canonical/fixture", tokenizer_revision: revision,
        // Final suffix markers deliberately have no match in the approved corpus.
        prompt_token_ids: [201, 202, 203], approved_token_ids: [[1, 2, 3, 4, 5, 6, 7]], preparation_lease: `lease-${prepares}` });
    }
    chats++; wire = body;
    return Response.json({ id: "fixture", object: "chat.completion", created: 1, model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
  } });
  const { model } = execution.bindModel({ providerId: "orvlet-engine", modelId: "fixture", providerConfig: registry.config, supportsJsonSchemaOutput: false,
    optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } } }).resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 64 }, requestAuth: { baseUrl: "http://127.0.0.1:18099/v1", apiKey: "fixture" } });
  try {
    await generateText({ model, prompt: "hello", maxRetries: 0 });
    assert.equal(prepares, 1); assert.equal(chats, 1);
    assert.equal(preparationHeaders!.get("authorization"), "Bearer fixture");
    assert.equal(preparationRedirect, "manual");
    assert.deepEqual(preparedBody.approved_text, ["explicit approved fixture"]);
    assert.equal(preparedBody.orvlet_lookaside_candidates, undefined);
    assert.equal(wire.orvlet_lookaside_preparation, "lease-1");
    assert.deepEqual(wire.orvlet_lookaside_candidates[0], [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(wire.orvlet_lookaside_candidates.length <= 32, true);
    assert.equal(wire.orvlet_lookaside_candidates.flat().length <= 512, true);
    const firstFiles = await readdir(join(workspace, ".orvlet"));
    assert.equal(firstFiles.filter((file) => file.endsWith(".sqlite")).length, 1);
    revision = "revision-B";
    await generateText({ model, prompt: "hello", maxRetries: 0 });
    assert.equal((await readdir(join(workspace, ".orvlet"))).filter((file) => file.endsWith(".sqlite")).length, 2);
    await saveGrant(settingsFile, workspace, "epoch-revoked", false);
    await generateText({ model, prompt: "hello", maxRetries: 0 });
    assert.equal(prepares, 2); assert.equal(chats, 3);
    assert.equal(wire.orvlet_lookaside_candidates, undefined);
    await saveGrant(settingsFile, workspace, "epoch-regrant");
    await generateText({ model, prompt: "hello", maxRetries: 0 });
    assert.equal((await readdir(join(workspace, ".orvlet"))).filter((file) => file.endsWith(".sqlite")).length, 3);
  } finally { await execution.closeWorkspaceLookaside(); }
}));

test("off-thread worker is canceled and disposed; remote identity cannot use local grant", async () => fixture(async (_home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "epoch-1");
  const owner = new WorkspaceLookasideOwner({ settingsFile, workspacePath: workspace, workspaceIdentity: workspace, remote: false });
  const controller = new AbortController();
  const exchange = owner.exchange({ tokenizerRevision: "A", consentEpoch: "epoch-1", approvedTokens: [[1, 2, 3, 4]], promptTokens: [100, 101, 102], signal: controller.signal });
  controller.abort();
  assert.deepEqual(await exchange, []);
  await owner.close();
  assert.equal(await owner.grant(), undefined);
  const remote = new WorkspaceLookasideOwner({ settingsFile, workspacePath: workspace, workspaceIdentity: `remote:ssh:${workspace}`, remote: true });
  assert.equal(await remote.grant(), undefined); await remote.close();
  assert.deepEqual(await readdir(workspace), []);
}));

import { createServer } from "node:http";
import { once } from "node:events";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { createAppModelAdapter } from "../src/app/app-model-construction.ts";

test("actual app factory supplies consent and worker to the model adapter over loopback HTTP", async () => fixture(async (home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "factory-epoch");
  let preparedBody: any; let chatBody: any;
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.setHeader("content-type", "application/json");
    response.setHeader("x-request-id", request.url === "/v1/lookaside/prepare" ? "preparation-only-id" : "actual-chat-response-id");
    if (request.url === "/v1/lookaside/prepare") {
      preparedBody = body;
      response.end(JSON.stringify({ model: "fixture", tokenizer_revision: "factory-revision", prompt_token_ids: [90, 91, 92],
        approved_token_ids: [[10, 11, 12, 13, 14]], preparation_lease: "factory-lease" }));
    } else {
      chatBody = body;
      if (body.stream) {
        response.setHeader("content-type", "text/event-stream");
        const chunk = (delta: any, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}`;
        response.end([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop"), "data: [DONE]"].join("\n\n") + "\n\n");
      } else {
        response.end(JSON.stringify({ id: "fixture", object: "chat.completion", created: 1, model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
      }
    }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  const ports = { options: () => ({ env: { HOME: home }, sourceTitle: "electron" }), appVersion: () => "fixture", configResult: () => ({ config: { network: {}, modelStream: { idleTimeoutMs: 10000 } } }),
    modelLogger: () => undefined, modelIoDir: () => join(home, "io"), workingDirectory: () => workspace, runtimeConfig: () => ({}) };
  const adapter = createAppModelAdapter(ports as never);
  const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "fixture" }), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL }) }));
  assert.equal(registry.ok, true); if (!registry.ok) return;
  try {
    const model = adapter.createModel({ providerId: "orvlet-engine", modelId: "fixture", providerConfig: registry.config,
      modelConfig: { enabled: true, properties: { contextWindow: 32768, requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
        outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false, supportsMidConversationSystem: true },
        optionSpecs: { maxOutputTokens: { max: 64, map: '{"max_tokens":maxOutputTokens,"presence_penalty":0}' }, reasoningLevel: { values: ["off"], map: "{}" } } } as never,
      options: { maxOutputTokens: 64, reasoningLevel: "off" },
      requestDependencies: { requestAuth: { source: { resolve: async () => ({ baseUrl: endpoint, apiKey: "fixture" }) } } },
    });
    await runWithModelInvocationContext({ engineSpeculationRequest: "auto" }, () => model.generateText({ messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], temperature: 0 }));
    assert.equal(chatBody.orvlet_speculation, "auto");
    assert.equal(chatBody.presence_penalty, 0);
    assert.deepEqual(chatBody.orvlet_lookaside_candidates[0], [10, 11, 12, 13, 14]);
    assert.equal(chatBody.orvlet_lookaside_preparation, "factory-lease");
    const { approved_text, ...original } = preparedBody;
    const { orvlet_lookaside_candidates: _candidates, orvlet_lookaside_preparation: _lease, ...actual } = chatBody;
    assert.deepEqual(actual, original, "no body field changes after native preparation except the two transport fields");
    assert.deepEqual(approved_text, ["explicit approved fixture"]);
    const completedIds: string[] = [];
    adapter.addStatusSink({ publish(event) { if (event.type === "model_request_completed" && event.providerRequestId) completedIds.push(event.providerRequestId); } });
    const events = await runWithModelInvocationContext({ engineSpeculationRequest: "auto" }, async () => {
      const events = [];
      for await (const event of model.streamText({ messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], temperature: 0 })) {
        if (event.type === "error") throw event.error;
        events.push(event);
      }
      return events;
    });
    assert.equal(events.filter((event) => event.type === "text_delta").map((event: any) => event.text).join(""), "ok");
    assert.equal(events.some((event) => event.type === "finish"), true);
    assert.deepEqual(completedIds, ["actual-chat-response-id"], "public request status retains the actual response X-Request-Id for native receipt correlation");
    assert.equal(chatBody.return_progress, undefined);
    assert.equal(chatBody.presence_penalty, 0);
    assert.equal(chatBody.orvlet_lookaside_preparation, "factory-lease");
    const streamOriginal = { ...preparedBody }; delete streamOriginal.approved_text;
    const streamActual = { ...chatBody }; delete streamActual.orvlet_lookaside_candidates; delete streamActual.orvlet_lookaside_preparation;
    assert.deepEqual(streamActual, streamOriginal);
  } finally { await adapter.closeWorkspaceLookaside(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}));

test("app owner closes an in-flight worker and resolves the pending exchange without drafts", async () => fixture(async (_home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "close-epoch");
  const owner = new WorkspaceLookasideOwner({ settingsFile, workspacePath: workspace, workspaceIdentity: workspace, remote: false });
  const pending = owner.exchange({ tokenizerRevision: "A", consentEpoch: "close-epoch", approvedTokens: [Array.from({ length: 4096 }, (_, index) => index + 1)],
    promptTokens: [5000, 5001, 5002], signal: new AbortController().signal });
  const deadline = Date.now() + 2000;
  while (owner.activeWorkerCount === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(owner.activeWorkerCount, 1);
  await owner.close();
  assert.deepEqual(await pending, []);
  assert.equal(owner.activeWorkerCount, 0);
}));

import { truncate } from "node:fs/promises";
import { openLookasideStore } from "@orvlet/shared/node/engine-lookaside";

test("retained partitions share the workspace byte quota without deleting existing data", async () => fixture(async (_home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "quota-epoch");
  const prior = await openLookasideStore({ workspaceRoot: workspace, workspaceIdentity: workspace,
    tokenizerRevision: "old", partitionKey: "old", enabled: true });
  assert.equal(prior.available, true); const priorPath = prior.path; prior.close();
  await truncate(priorPath, 64 * 1024 * 1024);
  const owner = new WorkspaceLookasideOwner({ settingsFile, workspacePath: workspace, workspaceIdentity: workspace, remote: false });
  try {
    assert.deepEqual(await owner.exchange({ tokenizerRevision: "new", consentEpoch: "quota-epoch", approvedTokens: [[1, 2, 3, 4]],
      promptTokens: [90, 91, 92], signal: new AbortController().signal }), []);
    assert.equal((await readdir(join(workspace, ".orvlet"))).filter((name) => name.endsWith(".sqlite")).length, 1);
  } finally { await owner.close(); }
}));

test("bounded worker covers late approved prefixes instead of exhausting blocks on overlapping keys", async () => fixture(async (_home, workspace, settingsFile) => {
  await saveGrant(settingsFile, workspace, "coverage-epoch");
  const owner = new WorkspaceLookasideOwner({ settingsFile, workspacePath: workspace, workspaceIdentity: workspace, remote: false });
  try {
    const ids = Array.from({ length: 400 }, (_, index) => index + 1);
    const blocks = await owner.exchange({ tokenizerRevision: "coverage", consentEpoch: "coverage-epoch",
      approvedTokens: [ids], promptTokens: [5000, 5001, 5002], signal: new AbortController().signal });
    assert.ok(blocks.length <= 32); assert.ok(blocks.flat().length <= 512);
    assert.ok(blocks.some((block) => block.some((id, offset) => id === 241 && block[offset + 1] === 242 && block[offset + 2] === 243 && block[offset + 3] === 244)),
      "late exact three-token prefix and continuation must be available to native dynamic indexing");
  } finally { await owner.close(); }
}));
