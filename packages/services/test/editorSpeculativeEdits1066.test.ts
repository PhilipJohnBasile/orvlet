import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { EditSuggestionRequest } from "@orvlet/shared";
import { editSuggestionResultSchema } from "../../shared/src/editorEditSuggestions.js";
import { createEditorCompletionService, type CompletionProviderFacts, type EditorCompletionServiceOptions } from "../src/editor-completions/editorCompletionService.js";

const original = "const value = fetchUser(1);\n";
const rewritten = original.replace("fetchUser", "loadUser");
const request = (patch: Partial<EditSuggestionRequest> = {}): EditSuggestionRequest => ({
  requestId: "edit-1066", workspacePath: "/tmp/fixture", path: "/tmp/fixture/main.ts",
  fileName: "main.ts", languageId: "typescript", before: "", region: original, after: "",
  cursor: 5, recentEdits: [], ...patch,
});
const facts: CompletionProviderFacts = {
  providerId: "orvlet-engine", name: "Orvlet Engine", apiType: "openai-chat-completions",
  baseUrl: "http://127.0.0.1:0/v1", local: true, keyless: false, engine: true, privacyFilter: false,
};
const answer = (usage?: unknown) => ({ choices: [{ message: { content: rewritten } }], ...(usage ? { usage } : {}) });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
};

async function engine(reply: () => { body?: unknown; status?: number; headers?: Record<string, string> }) {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    req.on("end", () => {
      requests.push({ ...JSON.parse(raw || "{}"), url: req.url, authorization: req.headers.authorization });
      const result = reply();
      res.writeHead(result.status ?? 200, { "content-type": "application/json", ...result.headers });
      res.end(JSON.stringify(result.body ?? answer()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function service(options: Partial<EditorCompletionServiceOptions> = {}, provider: CompletionProviderFacts = facts) {
  const runtimeCalls: Array<Record<string, unknown>> = [];
  const instance = createEditorCompletionService({
    fileAllowed: async () => true, currentModel: async () => ({ providerId: provider.providerId, modelId: "fixture-target" }),
    describeProvider: () => provider, generateText: async (params) => { runtimeCalls.push(params as unknown as Record<string, unknown>); return { text: rewritten }; },
    ...options,
  });
  return { instance, runtimeCalls };
}

test("1066 editor caller sends original text once to the owned engine and propagates actual prediction counts", async () => {
  const server = await engine(() => ({ body: answer({ completion_tokens_details: { accepted_prediction_tokens: 17, rejected_prediction_tokens: 3 } }) }));
  try {
    const token = "fixture-token";
    const { instance, runtimeCalls } = service({ engineEndpoint: async () => ({ baseUrl: server.baseUrl, token }) });
    const result = await instance.suggestEdit(request());
    assert.equal(result.status, "ok");
    assert.equal(editSuggestionResultSchema.safeParse(result).success, true);
    if (result.status !== "ok") return;
    assert.deepEqual(result.speculation, { mechanism: "original-text", acceptedTokens: 17, rejectedTokens: 3 });
    assert.equal(result.region, rewritten);
    assert.equal(runtimeCalls.length, 0);
    assert.equal(server.requests.length, 1);
    const sent = server.requests[0]!;
    assert.deepEqual(sent.prediction, { type: "content", content: original });
    assert.equal(sent.url, "/v1/chat/completions");
    assert.equal(sent.authorization, `Bearer ${token}`);
    assert.equal(sent.temperature, 0);
    assert.equal(sent.stream, false);
    assert.equal(sent.max_tokens, 1024);
    assert.match(String(sent.prompt_cache_key), /^editor-edit:[0-9a-f]{64}$/u);
    assert.doesNotMatch(JSON.stringify(sent.messages), /\/tmp\/fixture/u);
  } finally { await server.close(); }
});

test("1066 paired draft verification is named separately and missing counters never become zero", async () => {
  let usage: unknown = { speculative_decoding: { method: "draft-model", draft_model_id: "fixture-small-draft", accepted_tokens: 11, rejected_tokens: 2 } };
  const server = await engine(() => ({ body: answer(usage) }));
  try {
    const { instance } = service({ engineEndpoint: async () => ({ baseUrl: server.baseUrl, token: "fixture-token" }) });
    const paired = await instance.suggestEdit(request());
    assert.equal(paired.status, "ok");
    if (paired.status !== "ok") return;
    assert.deepEqual(paired.speculation, { mechanism: "draft-model", draftModelId: "fixture-small-draft", acceptedTokens: 11, rejectedTokens: 2 });
    assert.equal(editSuggestionResultSchema.safeParse(paired).success, true);
    usage = undefined;
    const ordinary = await instance.suggestEdit(request({ requestId: "ordinary" }));
    assert.equal(ordinary.status === "ok" && "speculation" in ordinary, false);
    usage = { completion_tokens_details: { accepted_prediction_tokens: -1, rejected_prediction_tokens: 2 } };
    const invalid = await instance.suggestEdit(request({ requestId: "invalid" }));
    assert.equal(invalid.status, "failed");
    assert.match(invalid.status === "failed" ? invalid.message : "", /invalid edit prediction result/u);
    usage = { completion_tokens_details: { accepted_prediction_tokens: 1, rejected_prediction_tokens: 0 },
      speculative_decoding: { method: "draft-model", draft_model_id: "fixture-small-draft", accepted_tokens: 2, rejected_tokens: 0 } };
    assert.equal((await instance.suggestEdit(request({ requestId: "conflicting" }))).status, "failed");
    assert.equal(server.requests.length, 4, "no retries");
  } finally { await server.close(); }
});

test("editor cache ownership trims logical identity and separates remote workspaces sharing a path", async () => {
  const server = await engine(() => ({ body: answer() }));
  try {
    const { instance } = service({ engineEndpoint: async () => ({ baseUrl: server.baseUrl, token: "fixture-token" }) });
    for (const [index, identity] of [" remote-a ", "remote-a", "remote-b", "   ", undefined].entries()) {
      await instance.suggestEdit(request({ requestId: `identity-${index}`, workspaceIdentity: identity }));
    }
    const keys = server.requests.map((r) => r.prompt_cache_key);
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[1], keys[2]);
    assert.equal(keys[3], keys[4]);
    assert.notEqual(keys[2], keys[4]);
  } finally { await server.close(); }
});

test("privacy filtering, foreign providers and remote consent retain the runtime path without prediction", async () => {
  for (const provider of [{ ...facts, privacyFilter: true }, { ...facts, engine: false, keyless: true }, { ...facts, local: false, providerId: "remote" }]) {
    const { instance, runtimeCalls } = service({ engineEndpoint: async () => { throw Error("must not ask for an engine endpoint"); } }, provider);
    const result = await instance.suggestEdit(request({ remoteConsentProviderId: provider.providerId }));
    assert.equal(result.status, "ok");
    assert.equal(runtimeCalls.length, 1);
    assert.equal(runtimeCalls[0]!.querySource, "editor_edit_suggestion");
    assert.equal("prediction" in runtimeCalls[0]!, false);
  }
  const remote = service({}, { ...facts, local: false, providerId: "remote" });
  assert.equal((await remote.instance.suggestEdit(request())).status, "needs-consent");
  assert.equal(remote.runtimeCalls.length, 0);
});

test("secret-file and invalid endpoint admission prevent native and runtime calls", async () => {
  let endpoints = 0;
  let fetches = 0;
  const { instance, runtimeCalls } = service({ engineEndpoint: async () => { endpoints++; return { baseUrl: "http://192.168.1.5:8080/v1", token: "fixture-token" }; },
    fetch: async () => { fetches++; throw Error("must not fetch"); } });
  assert.equal((await instance.suggestEdit(request({ fileName: ".env", path: "/tmp/fixture/.env" }))).status, "unavailable");
  assert.equal(endpoints, 0);
  const invalid = await instance.suggestEdit(request());
  assert.equal(invalid.status, "failed");
  assert.match(invalid.status === "failed" ? invalid.message : "", /not a loopback address/u);
  assert.equal(fetches, 0);
  assert.equal(runtimeCalls.length, 0);
});

test("engine redirects fail before forwarding code or credentials to a second endpoint", async () => {
  const destination = await engine(() => ({ body: answer() }));
  const source = await engine(() => ({ status: 307, headers: { location: `${destination.baseUrl}/chat/completions` } }));
  try {
    const { instance } = service({ engineEndpoint: async () => ({ baseUrl: source.baseUrl, token: "fixture-token" }) });
    assert.equal((await instance.suggestEdit(request())).status, "failed");
    assert.equal(source.requests.length, 1);
    assert.equal(destination.requests.length, 0);
  } finally { await source.close(); await destination.close(); }
});

test("cancelled endpoint acquisition and late native JSON never deliver an editor result", async () => {
  const ready = deferred<void>();
  const endpoint = deferred<{ baseUrl: string; token: string }>();
  let fetches = 0;
  const first = service({ engineEndpoint: async () => { ready.resolve(); return endpoint.promise; }, fetch: async () => { fetches++; throw Error("must not fetch"); } });
  const pending = first.instance.suggestEdit(request());
  await ready.promise;
  await first.instance.cancel({ requestId: "edit-1066" });
  endpoint.resolve({ baseUrl: "http://127.0.0.1:12345/v1", token: "fixture-token" });
  assert.deepEqual(await pending, { status: "cancelled" });
  assert.equal(fetches, 0);

  const reading = deferred<void>();
  const json = deferred<unknown>();
  const second = service({ engineEndpoint: async () => ({ baseUrl: "http://127.0.0.1:12345/v1", token: "fixture-token" }),
    fetch: async () => ({ ok: true, json: async () => { reading.resolve(); return json.promise; } }) as Response });
  const late = second.instance.suggestEdit(request());
  await reading.promise;
  await second.instance.cancel({ requestId: "edit-1066" });
  json.resolve(answer({ completion_tokens_details: { accepted_prediction_tokens: 9, rejected_prediction_tokens: 1 } }));
  assert.deepEqual(await late, { status: "cancelled" });
});

test("late runtime results also remain cancelled, and the public result bounds actual observations", async () => {
  const entered = deferred<void>();
  const output = deferred<{ text: string }>();
  const { instance } = service({ generateText: async () => { entered.resolve(); return output.promise; } }, { ...facts, engine: false });
  const pending = instance.suggestEdit(request());
  await entered.promise;
  await instance.cancel({ requestId: "edit-1066" });
  output.resolve({ text: rewritten });
  assert.deepEqual(await pending, { status: "cancelled" });
  const ok = { status: "ok", region: rewritten, providerId: "fixture", modelId: "fixture", latencyMs: 1 };
  for (const speculation of [
    { mechanism: "draft-model", acceptedTokens: 1, rejectedTokens: 0 },
    { mechanism: "original-text", draftModelId: "invented", acceptedTokens: 1, rejectedTokens: 0 },
    { mechanism: "original-text", acceptedTokens: 1_000_001, rejectedTokens: 0 },
  ]) assert.equal(editSuggestionResultSchema.safeParse({ ...ok, speculation }).success, false);
});
