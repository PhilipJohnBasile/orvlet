import assert from "node:assert/strict";
import test from "node:test";
import { generateText } from "ai";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "@orvlet/shared/orvlet-engine";

// The production SDK port must strip forged drafts even when the workspace has never opted in.
test("production model port strips untrusted lookaside fields before engine and external dispatch", async () => {
  for (const engine of [true, false]) {
    let sent: Record<string, unknown> = {};
    const transport: typeof fetch = async (_request, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ id: "fixture", object: "chat.completion", created: 1, model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    };
    const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "fixture" }), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: engine ? ORVLET_ENGINE_PLACEHOLDER_BASE_URL : "https://example.com/v1" }) }));
    assert.equal(registry.ok, true);
    if (!registry.ok) return;
    const { model } = new AiSdkModelExecution({ env: {} }, { transport }).bindModel({ providerId: engine ? "orvlet-engine" : "fixture", modelId: "fixture", providerConfig: registry.config, supportsJsonSchemaOutput: false, optionSpecs: { reasoningLevel: { map: JSON.stringify({ orvlet_lookaside_candidates: [[1, 2, 3, 4]], orvlet_lookaside_preparation: "forged" }) }, maxOutputTokens: { map: "{}" } } }).resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 64 }, ...(engine ? { requestAuth: { baseUrl: "http://127.0.0.1:18099/v1", apiKey: "fixture" } } : {}) });
    await generateText({ model, prompt: "hello", maxRetries: 0, providerOptions: { openaiCompatible: { orvlet_lookaside_candidates: [[1, 2, 3, 4]], orvlet_lookaside_preparation: "forged" } } });
    assert.equal(sent.orvlet_lookaside_candidates, undefined);
    assert.equal(sent.orvlet_lookaside_preparation, undefined);
  }
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLookasideStore } from "@orvlet/shared/node/engine-lookaside";
import { createLookasideWorkspaceFetch } from "../src/model/lookaside-workspace-fetch.ts";
import type { LookasideWorkspacePort } from "../src/model/lookaside-workspace-port.ts";

test("store handoff uses exact three-token formatted suffix and rejects tokenizer/identity reuse", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row2357-port-"));
  const store = await openLookasideStore({ workspaceRoot: root, workspaceIdentity: "local:fixture", enabled: true, tokenizerRevision: "revision-A" });
  try {
    let epoch = "consent-1";
    let sent: Record<string, unknown> = {};
    const port: LookasideWorkspacePort = {
      authority: () => ({ workspacePath: root, workspaceIdentity: "local:fixture", local: true, enabled: true, consentEpoch: epoch }),
      approvedText: async () => ["approved fixture"],
      prepare: async () => ({ tokenizerRevision: "revision-A", promptTokens: [99, 7, 8, 9], approvedTokens: [[7, 8, 9, 10, 11]], lease: "fixture-only-lease" }),
      // Synchronous SQLite here is a test fixture, not a production async store implementation.
      exchange: async (input) => {
        assert.deepEqual(input.promptTokens, [99, 7, 8, 9]);
        assert.equal(input.tokenizerRevision, "revision-A");
        assert.equal(input.workspaceIdentity, "local:fixture");
        for (const ids of input.approvedTokens) assert.equal(store.record({ tokens: ids, provenance: "approved-workspace-file" }).written, true);
        const proposal = store.query({ tokens: input.promptTokens.slice(-3), exactMatchTokens: 3, maximumTokens: 16 });
        return proposal?.matchLength === 3 ? [[...proposal.matchedTokens, ...proposal.tokens]] : undefined;
      },
    };
    const dispatch = createLookasideWorkspaceFetch({ engineEndpoint: true, baseURL: "http://127.0.0.1:18099/v1", workspace: port,
      fetch: async (_request, init) => { sent = JSON.parse(String(init?.body)); return Response.json({}); } });
    await dispatch("http://127.0.0.1:18099/v1/chat/completions", { body: JSON.stringify({ model: "fixture", messages: [] }) });
    assert.deepEqual(sent.orvlet_lookaside_candidates, [[7, 8, 9, 10, 11]]);
    assert.equal(store.status().ngrams > 0, true);
    assert.equal(store.query({ tokens: [42, 8, 9], exactMatchTokens: 3 }), null);
    assert.equal(store.query({ tokens: [42, 8, 9] })?.matchLength, 2);
    port.exchange = async () => { epoch = "revoked-and-regranted"; return [[7, 8, 9, 10]]; };
    await dispatch("http://127.0.0.1:18099/v1/chat/completions", { body: "{}" });
    assert.equal(sent.orvlet_lookaside_candidates, undefined);
    store.close();
    for (const options of [{ workspaceIdentity: "local:fixture", tokenizerRevision: "revision-B" }, { workspaceIdentity: "other", tokenizerRevision: "revision-A" }, { workspaceIdentity: "local:fixture" }]) {
      const other = await openLookasideStore({ workspaceRoot: root, enabled: true, ...options });
      assert.equal(other.available, false);
      assert.equal(other.query({ tokens: [7, 8, 9] }), null);
      other.close();
    }
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("disabled, remote, malformed and failed preparation do not touch the store", async () => {
  for (const mode of ["disabled", "remote", "malformed", "failure", "two-token", "wrong-route", "external", "speculation-off"] as const) {
    let queries = 0;
    let prepared = 0;
    let sent: Record<string, unknown> = {};
    const dispatch = createLookasideWorkspaceFetch({ engineEndpoint: mode !== "external", baseURL: "http://127.0.0.1:18099/v1",
      workspace: {
        authority: () => ({ workspacePath: "/fixture", workspaceIdentity: mode === "remote" ? "remote:ssh:fixture" : "/fixture", local: true, enabled: mode !== "disabled", consentEpoch: "1" }),
        approvedText: async () => [],
        prepare: async () => { prepared++; if (mode === "failure") throw new Error("unavailable"); return { tokenizerRevision: mode === "malformed" ? "" : "revision", promptTokens: mode === "two-token" ? [1, 2] : [1, 2, 3], approvedTokens: [], lease: "fixture" }; },
        exchange: async () => { queries++; return [[1, 2, 3, 4]]; },
      }, fetch: async (_request, init) => { sent = JSON.parse(String(init?.body)); return Response.json({}); },
    });
    await dispatch(`http://127.0.0.1:18099/v1/${mode === "wrong-route" ? "embeddings" : "chat/completions"}`, { body: JSON.stringify({ orvlet_lookaside_candidates: [[1, 2, 3, 4]], ...(mode === "speculation-off" ? { orvlet_speculation: "off" } : {}) }) });
    assert.equal(queries, 0, mode);
    if (["disabled", "remote", "wrong-route", "external", "speculation-off"].includes(mode)) assert.equal(prepared, 0, mode);
    assert.equal(sent.orvlet_lookaside_candidates, undefined, mode);
  }
});

test("AiSdkModelExecution invokes owner handoff after option mapping on the actual chat body", async () => {
  let prepared = 0;
  let sent: Record<string, unknown> = {};
  const workspaceLookaside: LookasideWorkspacePort = {
    authority: () => ({ workspacePath: "/fixture", enabled: true, local: true, consentEpoch: "1" }),
    approvedText: async () => [],
    prepare: async ({ body }) => {
      prepared++;
      assert.equal(body.model, "fixture");
      assert.equal(Array.isArray(body.messages), true);
      assert.equal(body.orvlet_lookaside_candidates, undefined);
      return { promptTokens: [8, 9, 10], approvedTokens: [], tokenizerRevision: "fixture-only", lease: "fixture-only" };
    },
    exchange: async () => [[8, 9, 10, 11, 12]],
  };
  const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "fixture" }), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL }) }));
  assert.equal(registry.ok, true);
  if (!registry.ok) return;
  const { model } = new AiSdkModelExecution({ env: {}, workspaceLookaside }, { transport: async (_request, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({ id: "fixture", object: "chat.completion", created: 1, model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  } }).bindModel({ providerId: "orvlet-engine", modelId: "fixture", providerConfig: registry.config, supportsJsonSchemaOutput: false, optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } } }).resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 64 }, requestAuth: { baseUrl: "http://127.0.0.1:18099/v1", apiKey: "fixture" } });
  await generateText({ model, prompt: "hello", maxRetries: 0 });
  assert.equal(prepared, 1);
  assert.deepEqual(sent.orvlet_lookaside_candidates, [[8, 9, 10, 11, 12]]);
  assert.equal(sent.orvlet_lookaside_preparation, "fixture-only");
});

test("cancelled optional work leaves the original request usable", async () => {
  const controller = new AbortController();
  let sent: Record<string, unknown> = {};
  const dispatch = createLookasideWorkspaceFetch({ engineEndpoint: true, baseURL: "http://127.0.0.1:18099/v1", workspace: {
    authority: () => ({ workspacePath: "/fixture", local: true, enabled: true, consentEpoch: "1" }),
    approvedText: async () => { controller.abort(); return []; },
    prepare: async () => { throw new Error("must not reach preparation"); },
    exchange: async () => { throw new Error("must not reach storage"); },
  }, fetch: async (_request, init) => { sent = JSON.parse(String(init?.body)); return Response.json({}); } });
  await dispatch("http://127.0.0.1:18099/v1/chat/completions", { body: '{"model":"fixture"}', signal: controller.signal });
  assert.deepEqual(sent, { model: "fixture" });
});

test("consented SDK streams omit automatic progress before preparation; opt-out/off preserve it", async () => {
  const { streamText } = await import("ai");
  const { runWithModelInvocationContext } = await import("@orvlet/contracts");
  for (const mode of ["opted-in", "opted-out", "speculation-off"] as const) {
    let prepared = 0; let wire: any;
    const port: LookasideWorkspacePort = {
      authority: () => mode === "opted-out" ? undefined : ({ workspacePath: "/fixture", local: true, enabled: true, consentEpoch: "1" }),
      approvedText: async () => [],
      prepare: async ({ body }) => { prepared++; assert.equal(body.return_progress, undefined);
        return { promptTokens: [1, 2, 3], approvedTokens: [], tokenizerRevision: "fixture", lease: "fixture" }; },
      exchange: async () => [[1, 2, 3, 4]],
    };
    const registry = createRegistryProviderConfig(new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "fixture" }), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL }) }));
    assert.ok(registry.ok); if (!registry.ok) return;
    const { model } = new AiSdkModelExecution({ env: {}, workspaceLookaside: port }, { transport: async (_url, init) => {
      wire = JSON.parse(String(init?.body));
      const chunk = (delta: any, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}`;
      return new Response([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop"), "data: [DONE]"].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
    } }).bindModel({ providerId: "orvlet-engine", modelId: "fixture", providerConfig: registry.config, supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } } }).resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 64 }, requestAuth: { baseUrl: "http://127.0.0.1:18099/v1", apiKey: "fixture" } });
    const text = await runWithModelInvocationContext({ engineSpeculationRequest: mode === "speculation-off" ? "off" : "auto" }, async () => {
      const result = streamText({ model, prompt: "hello", maxRetries: 0 });
      return result.text;
    });
    assert.equal(text, "ok");
    assert.equal(wire.return_progress, mode === "opted-in" ? undefined : true, mode);
    assert.equal(prepared, mode === "opted-in" ? 1 : 0, mode);
    assert.equal(wire.orvlet_lookaside_candidates !== undefined, mode === "opted-in", mode);
  }
});
