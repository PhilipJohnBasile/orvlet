// Run with: pnpm exec tsx --test packages/services/test/editorCompletionService.test.ts
// The Local Host's editor completion service (specs/inline-tab-completion.md) against a scripted
// fake model server on 127.0.0.1 (FIM path) and a fake agent text generator (chat path).
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAT_COMPLETION_CURSOR, EDIT_REGION_END, EDIT_REGION_START, formatFimPrompt, type EditFlowRequest, type EditorCompletionRequest, type EditSuggestionRequest } from "@orvlet/shared";
import {
  createEditorCompletionService,
  type CompletionProviderFacts,
  type EditorCompletionServiceOptions,
} from "../src/editor-completions/editorCompletionService.js";

interface FakeModel {
  baseUrl: string;
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function fakeModel(answer: (body: Record<string, unknown>) => { status?: number; text?: string; delayMs?: number }): Promise<FakeModel> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ ...body, url: request.url, authorization: request.headers.authorization });
      const reply = answer(body);
      setTimeout(() => {
        if (response.destroyed) return;
        response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "cmpl-1", object: "text_completion", choices: [{ index: 0, text: reply.text ?? "", finish_reason: "stop" }] }));
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const request = (overrides: Partial<EditorCompletionRequest> = {}): EditorCompletionRequest => ({
  requestId: "r1",
  workspacePath: "/tmp/project",
  path: "/tmp/project/main.ts",
  fileName: "main.ts",
  languageId: "typescript",
  prefix: "function add(a: number, b: number) {\n  return ",
  suffix: ";\n}\n",
  indentUnit: "  ",
  multiline: true,
  maxLines: 8,
  fimFormat: "auto",
  ...overrides,
});

function provider(overrides: Partial<CompletionProviderFacts> = {}): CompletionProviderFacts {
  return {
    providerId: "local-llama",
    name: "llama.cpp",
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    local: true,
    keyless: true,
    privacyFilter: false,
    engine: false,
    ...overrides,
  };
}

function service(overrides: Partial<EditorCompletionServiceOptions> & { facts?: CompletionProviderFacts; modelId?: string }) {
  const chatCalls: Array<Record<string, unknown>> = [];
  const instance = createEditorCompletionService({
    fileAllowed: async () => true,
    currentModel: async () => ({ providerId: overrides.facts?.providerId ?? "local-llama", modelId: overrides.modelId ?? "qwen2.5-coder-1.5b" }),
    describeProvider: () => overrides.facts ?? provider(),
    generateText: async (params) => {
      chatCalls.push(params as unknown as Record<string, unknown>);
      return { text: "```ts\na + b\n```" };
    },
    ...overrides,
  });
  return { instance, chatCalls };
}

test("FIM path: a keyless local OpenAI-compatible endpoint gets the Qwen prompt with stop tokens", async () => {
  const model = await fakeModel(() => ({ text: "a + b;\n}" }));
  try {
    const { instance, chatCalls } = service({ facts: provider({ baseUrl: model.baseUrl }) });
    const described = await instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" });
    assert.equal(described.path, "fim");
    assert.equal(described.fimFormat, "qwen");
    const result = await instance.complete(request());
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.text, "a + b", "the part that repeats the suffix is cut");
    assert.equal(result.path, "fim");
    assert.equal(chatCalls.length, 0);
    const sent = model.requests[0]!;
    assert.equal(sent.token_healing, undefined, "external FIM servers receive no engine extension");
    assert.equal(sent.url, "/v1/completions");
    assert.equal(sent.model, "qwen2.5-coder-1.5b");
    assert.equal(sent.prompt, formatFimPrompt(request().prefix, request().suffix, "qwen"));
    assert.equal(sent.max_tokens, 512);
    assert.equal(sent.stream, false);
    assert.ok((sent.stop as string[]).includes("<|endoftext|>"));
  } finally {
    await model.close();
  }
});

test("Orvlet Engine FIM path: the running engine's raw /v1/completions with its token, asked per request", async () => {
  const token = "a".repeat(64);
  const engine = await fakeModel(() => ({ text: "a + b;\n}" }));
  const endpoints: string[] = [];
  try {
    const facts = provider({ providerId: "orvlet-engine", name: "Orvlet Engine", engine: true, baseUrl: "http://127.0.0.1:0/v1" });
    const { instance, chatCalls } = service({
      facts,
      modelId: "mlx-community/Qwen2.5-Coder-1.5B-Instruct-4bit",
      engineEndpoint: async () => {
        endpoints.push("asked");
        return { baseUrl: engine.baseUrl, token };
      },
    });
    const described = await instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" });
    assert.equal(described.path, "fim");
    assert.equal(described.fimFormat, "qwen");
    assert.equal(endpoints.length, 0, "describing never starts the engine");
    const first = await instance.complete(request());
    assert.equal(first.status, "ok");
    assert.equal(first.status === "ok" && first.path, "fim");
    assert.equal(first.status === "ok" && first.text, "a + b");
    await instance.complete(request({ requestId: "r2" }));
    assert.equal(endpoints.length, 2, "the endpoint and token are asked for each request (a restarted engine has new ones)");
    assert.equal(chatCalls.length, 0);
    const sent = engine.requests[0]!;
    assert.deepEqual(sent, {
      url: "/v1/completions", authorization: `Bearer ${token}`,
      model: "mlx-community/Qwen2.5-Coder-1.5B-Instruct-4bit",
      prompt: formatFimPrompt(request().prefix, request().suffix, "qwen"),
      max_tokens: 512, temperature: 0.2, stream: false,
      stop: ["<|endoftext|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|file_sep|>", "<|im_end|>", "\n\n\n"],
    });
    // An engine model without a FIM format, or with the privacy filter on, uses the chat path.
    const chatModel = service({ facts, modelId: "mlx-community/Qwen3-0.6B-4bit", engineEndpoint: async () => ({ baseUrl: engine.baseUrl, token }) });
    assert.equal((await chatModel.instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" })).path, "chat");
    const filtered = service({ facts: { ...facts, privacyFilter: true }, modelId: "qwen2.5-coder-1.5b", engineEndpoint: async () => ({ baseUrl: engine.baseUrl, token }) });
    assert.equal((await filtered.instance.complete(request())).status === "ok", true);
    assert.equal(filtered.chatCalls.length, 1, "the privacy filter keeps the chat path");
    // An endpoint that is not this Mac's loopback is refused before any code is sent.
    const before = engine.requests.length;
    const hostile = service({ facts, modelId: "qwen2.5-coder-1.5b", engineEndpoint: async () => ({ baseUrl: "http://192.168.1.9:8080/v1", token }) });
    const refused = await hostile.instance.complete(request());
    assert.equal(refused.status, "failed");
    assert.match(refused.status === "failed" ? refused.message : "", /not a loopback address/u);
    assert.equal(engine.requests.length, before);
    assert.doesNotMatch(refused.status === "failed" ? refused.message : "", new RegExp(token, "u"), "the token is never reported");
  } finally {
    await engine.close();
  }
});

test("chat path for models without a FIM format, the Orvlet Engine without an engine port, credentials or a privacy filter", async () => {
  for (const facts of [
    provider({ engine: true, baseUrl: "http://127.0.0.1:0/v1" }),
    provider({ keyless: false }),
    provider({ privacyFilter: true }),
    provider({ apiType: "anthropic-messages" }),
  ]) {
    const { instance, chatCalls } = service({ facts });
    const result = await instance.complete(request());
    assert.equal(result.status === "ok" && result.path, "chat");
    assert.equal(result.status === "ok" && result.text, "a + b", "the code fence is removed");
    const call = chatCalls[0]!;
    assert.equal(call.querySource, "editor_completion");
    assert.match(String(call.prompt), new RegExp(`return ${CHAT_COMPLETION_CURSOR.replace(/[|]/gu, "\\|")};`, "u"));
    assert.doesNotMatch(String(call.prompt), /\/tmp\/project/u, "no path is sent");
  }
  const { instance } = service({ modelId: "llama-3-8b-instruct" });
  assert.equal((await instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" })).path, "chat");
});

test("a remote provider needs the user's consent for that provider", async () => {
  const { instance, chatCalls } = service({ facts: provider({ providerId: "cloud", name: "Cloud AI", local: false, keyless: false }) });
  const refused = await instance.complete(request());
  assert.deepEqual(refused, { status: "needs-consent", providerId: "cloud", message: "Code near the cursor would be sent to Cloud AI." });
  assert.equal(chatCalls.length, 0, "nothing was sent");
  const other = await instance.complete(request({ remoteConsentProviderId: "someone-else" }));
  assert.equal(other.status, "needs-consent");
  const allowed = await instance.complete(request({ remoteConsentProviderId: "cloud" }));
  assert.equal(allowed.status, "ok");
});

test("cancel aborts the running request; a timeout fails without a retry", async () => {
  const model = await fakeModel(() => ({ text: "late", delayMs: 400 }));
  try {
    const { instance } = service({ facts: provider({ baseUrl: model.baseUrl }), timeoutMs: 200 });
    const timed = await instance.complete(request());
    assert.deepEqual(timed, { status: "failed", message: "The model did not answer within 0 s." });
    assert.equal(model.requests.length, 1, "no retry");
    const { instance: patient } = service({ facts: provider({ baseUrl: model.baseUrl }) });
    const running = patient.complete(request({ requestId: "r2" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await patient.cancel({ requestId: "r2" });
    assert.deepEqual(await running, { status: "cancelled" });
  } finally {
    await model.close();
  }
});

test("invalid requests are refused before anything is sent", async () => {
  const { instance, chatCalls } = service({});
  await assert.rejects(instance.complete(request({ fileName: "src/main.ts" })), /file name, not a path/u);
  await assert.rejects(instance.complete(request({ prefix: "x".repeat(8_001) })), /prefix/u);
  await assert.rejects(instance.complete(request({ indentUnit: "x" })), /indent unit/u);
  await assert.rejects(instance.complete({ ...request(), extra: 1 } as EditorCompletionRequest), /Invalid completion request/u);
  assert.equal(chatCalls.length, 0);
  const none = createEditorCompletionService({
    fileAllowed: async () => true,
    currentModel: async () => null,
    describeProvider: () => null,
    generateText: async () => ({ text: "" }),
  });
  assert.deepEqual(await none.complete(request()), { status: "unavailable", message: "Choose a model in Settings → Models to use AI completions." });
});

test("an empty or echo-only answer is no suggestion; server errors are reported", async () => {
  const model = await fakeModel((body) => (String(body.prompt).includes("ERR") ? { status: 500, text: "" } : { text: "   \n" }));
  try {
    const { instance } = service({ facts: provider({ baseUrl: model.baseUrl }) });
    const empty = await instance.complete(request());
    assert.equal(empty.status, "empty");
    const failed = await instance.complete(request({ prefix: "ERR " }));
    assert.equal(failed.status, "failed");
    assert.match(failed.status === "failed" ? failed.message : "", /answered 500/u);
  } finally {
    await model.close();
  }
});

test("a local address the user marked as forwarding to a cloud service is remote: consent and no FIM", async () => {
  const { describeCompletionProvider } = await import("../src/editor-completions/completionProviderFacts.js");
  const provider = (privacyFilter: unknown) =>
    ({
      providerId: "gateway",
      providerName: "LAN gateway",
      config: {
        access: { type: "api-key" },
        api: { type: "openai-chat-completions", baseUrl: "http://192.168.1.20:8080/v1", ...(privacyFilter ? { privacyFilter } : {}) },
      },
      models: [],
    }) as never;
  const plain = describeCompletionProvider([provider(null)], "gateway")!;
  assert.equal(plain.local, true);
  const marked = describeCompletionProvider([provider({ enabled: false, endpointLocality: "remote" })], "gateway")!;
  assert.equal(marked.local, false, "endpointLocality remote wins over the address");
  const { instance, chatCalls } = service({ facts: marked, modelId: "qwen2.5-coder-7b" });
  const refused = await instance.complete(request());
  assert.equal(refused.status, "needs-consent");
  assert.equal(chatCalls.length, 0, "no code was sent");
  assert.equal((await instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" })).path, "chat", "never the unfiltered FIM path");
});

test("a FIM request that is redirected fails instead of following the redirect", async () => {
  const target = await fakeModel(() => ({ text: "should never be asked" }));
  const redirecting = createServer((_request, response) => {
    response.writeHead(307, { location: `${target.baseUrl}/completions` });
    response.end();
  });
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/v1`;
    const { instance } = service({ facts: provider({ baseUrl }) });
    const result = await instance.complete(request());
    assert.equal(result.status, "failed");
    assert.equal(target.requests.length, 0, "the code never reached the redirect target");
  } finally {
    redirecting.closeAllConnections();
    await new Promise((resolve) => redirecting.close(resolve));
    await target.close();
  }
});

// Edit suggestions (specs/edit-suggestions.md): the chat path through the agent runtime's text generator.
const editRequest = (overrides: Partial<EditSuggestionRequest> = {}): EditSuggestionRequest => ({
  requestId: "e1",
  workspacePath: "/tmp/project",
  path: "/tmp/project/user.ts",
  fileName: "user.ts",
  languageId: "ts",
  before: "",
  region: "const a = getUser(1);\nconst b = fetchUser(2);\n",
  after: "",
  cursor: 21,
  recentEdits: [{ before: "const a = fetchUser(1);", after: "const a = getUser(1);" }],
  ...overrides,
});

test("suggestEdit sends one chat request with the region prompt and returns the rewritten region", async () => {
  const { instance, chatCalls } = service({
    generateText: async (params) => {
      chatCalls.push(params as unknown as Record<string, unknown>);
      return { text: `${EDIT_REGION_START}const a = getUser(1);\nconst b = getUser(2);\n${EDIT_REGION_END}` };
    },
  });
  const result = await instance.suggestEdit(editRequest());
  assert.equal(result.status, "ok");
  assert.equal(result.status === "ok" && result.region, "const a = getUser(1);\nconst b = getUser(2);\n");
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0]!.querySource, "editor_edit_suggestion");
  assert.equal(chatCalls[0]!.maxOutputTokens, 1024);
  assert.ok(String(chatCalls[0]!.prompt).includes(`${EDIT_REGION_START}const a = getUser(1);${CHAT_COMPLETION_CURSOR}\nconst b = fetchUser(2);\n${EDIT_REGION_END}`));
  assert.ok(String(chatCalls[0]!.prompt).includes("const a = fetchUser(1);"), "the recent edit is in the prompt");
  // Even a FIM-capable local model uses the chat path for edits.
  assert.equal(chatCalls[0]!.selection && (chatCalls[0]!.selection as { modelId: string }).modelId, "qwen2.5-coder-1.5b");
});

test("suggestEdit: unchanged answers are empty, remote providers need consent, invalid requests are refused", async () => {
  const unchanged = service({ generateText: async () => ({ text: editRequest().region }) });
  assert.equal((await unchanged.instance.suggestEdit(editRequest())).status, "empty");
  const remote = service({ facts: provider({ providerId: "cloud", name: "Cloud AI", local: false, keyless: false }) });
  assert.deepEqual(await remote.instance.suggestEdit(editRequest()), {
    status: "needs-consent",
    providerId: "cloud",
    message: "Code near the cursor would be sent to Cloud AI.",
  });
  assert.equal(remote.chatCalls.length, 0, "nothing was sent");
  assert.equal((await remote.instance.suggestEdit(editRequest({ remoteConsentProviderId: "cloud" }))).status, "ok");
  assert.equal(remote.chatCalls.length, 1, "sent once the user allowed that provider");
  await assert.rejects(unchanged.instance.suggestEdit(editRequest({ cursor: 999 })), /outside the region/u);
  await assert.rejects(unchanged.instance.suggestEdit(editRequest({ fileName: "a/b.ts" })), /file name, not a path/u);
});

test("suggestEdit: cancel aborts, a timeout fails without a retry, errors are reported", async () => {
  let calls = 0;
  const slow = service({
    timeoutMs: 100,
    generateText: (params) => {
      calls += 1;
      return new Promise((_resolve, reject) => params.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  assert.deepEqual(await slow.instance.suggestEdit(editRequest()), { status: "failed", message: "The model did not answer within 0 s." });
  assert.equal(calls, 1, "no retry");
  const patient = service({
    generateText: (params) => new Promise((_resolve, reject) => params.signal.addEventListener("abort", () => reject(new Error("aborted")))),
  });
  const running = patient.instance.suggestEdit(editRequest({ requestId: "e2" }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await patient.instance.cancel({ requestId: "e2" });
  assert.deepEqual(await running, { status: "cancelled" });
  const broken = service({ generateText: async () => Promise.reject(new Error("model not loaded\nstack")) });
  assert.deepEqual(await broken.instance.suggestEdit(editRequest()), { status: "failed", message: "The edit suggestion request failed: model not loaded" });
});

// Edit flow (specs/editor-edit-flow.md): the intent and remaining steps of edits across files.
// The Host checks every tracked file on disk (specs/editor-edit-flow.md), so the project is real.
const FLOW_ROOT = mkdtempSync(join(tmpdir(), "orvlet-edit-flow-"));
mkdirSync(join(FLOW_ROOT, "src"));
for (const name of ["api.ts", "profile.ts"]) writeFileSync(join(FLOW_ROOT, "src", name), "x\n");
test.after(() => rmSync(FLOW_ROOT, { recursive: true, force: true }));
const flowRequest = (overrides: Partial<EditFlowRequest> = {}): EditFlowRequest => ({
  requestId: "f1",
  workspacePath: FLOW_ROOT,
  files: [
    { path: "src/api.ts", diff: "--- a/src/api.ts\n+++ b/src/api.ts\n@@ -1,1 +1,1 @@\n-export function fetchUser() {}\n+export function loadUser() {}" },
    { path: "src/profile.ts", diff: "--- a/src/profile.ts\n+++ b/src/profile.ts\n@@ -1,1 +1,1 @@\n-fetchUser();\n+loadUser();" },
  ],
  dependents: [{ path: "src/settings.ts", line: 3, symbol: "fetchUser" }],
  ...overrides,
});

test("synthesizeEditFlow sends the diffs and dependents in one chat request and parses intent and steps", async () => {
  const { instance, chatCalls } = service({
    generateText: async (params) => {
      chatCalls.push(params as unknown as Record<string, unknown>);
      return {
        text: '```json\n{"intent": "Renaming fetchUser to loadUser", "steps": [{"title": "Update settings.ts", "path": "src/settings.ts"}, {"title": "Run the tests", "path": "/etc/passwd"}]}\n```',
      };
    },
  });
  const result = await instance.synthesizeEditFlow(flowRequest());
  assert.deepEqual(result, {
    status: "ok",
    intent: "Renaming fetchUser to loadUser",
    steps: [{ title: "Update settings.ts", path: "src/settings.ts" }, { title: "Run the tests" }],
    providerId: "local-llama",
    modelId: "qwen2.5-coder-1.5b",
    latencyMs: result.status === "ok" ? result.latencyMs : 0,
  });
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0]!.querySource, "editor_edit_flow");
  const prompt = String(chatCalls[0]!.prompt);
  assert.ok(prompt.includes("+export function loadUser() {}"));
  assert.ok(prompt.includes("- src/settings.ts:3 uses fetchUser"));
});

test("synthesizeEditFlow drops a step that only undoes the developer's edit (row 1246 revert guard)", async () => {
  const revert = { title: "Restore fetchUser", kind: "edit", path: "src/api.ts", edit: { original: "export function loadUser() {}", replacement: "export function fetchUser() {}" } };
  const forward = { title: "Update settings.ts", kind: "edit", path: "src/settings.ts" };
  const mixed = service({ generateText: async () => ({ text: JSON.stringify({ intent: "Renaming fetchUser to loadUser", steps: [revert, forward] }) }) });
  const result = await mixed.instance.synthesizeEditFlow(flowRequest());
  assert.equal(result.status, "ok");
  assert.deepEqual(result.status === "ok" ? result.steps : [], [forward]);
  const onlyRevert = service({ generateText: async () => ({ text: JSON.stringify({ intent: "Renaming", steps: [revert] }) }) });
  assert.equal((await onlyRevert.instance.synthesizeEditFlow(flowRequest())).status, "empty");
});

test("synthesizeEditFlow asks for reasoning disabled only when the model offers it", async () => {
  const answer = { text: '{"intent": "x", "steps": [{"title": "y"}]}' };
  const offered = service({ reasoningLevels: () => ["disabled", "enabled"], generateText: async (params) => { offered.chatCalls.push(params as unknown as Record<string, unknown>); return answer; } });
  assert.equal((await offered.instance.synthesizeEditFlow(flowRequest())).status, "ok");
  assert.deepEqual((offered.chatCalls[0]!.selection as { options?: unknown }).options, { reasoningLevel: "disabled" });

  const notOffered = service({ reasoningLevels: () => ["default"], generateText: async (params) => { notOffered.chatCalls.push(params as unknown as Record<string, unknown>); return answer; } });
  await notOffered.instance.synthesizeEditFlow(flowRequest());
  assert.equal((notOffered.chatCalls[0]!.selection as { options?: unknown }).options, undefined);

  // Edit suggestions keep the user's reasoning level.
  const suggestion = service({ reasoningLevels: () => ["disabled", "enabled"] });
  await suggestion.instance.suggestEdit(editRequest());
  assert.equal((suggestion.chatCalls[0]!.selection as { options?: unknown }).options, undefined);
});

test("synthesizeEditFlow: consent, empty answers, invalid paths, timeout without retry", async () => {
  const remote = service({ facts: provider({ providerId: "cloud", name: "Cloud AI", local: false, keyless: false }) });
  assert.deepEqual(await remote.instance.synthesizeEditFlow(flowRequest()), {
    status: "needs-consent",
    providerId: "cloud",
    message: "Your edits would be sent to Cloud AI.",
  });
  assert.equal(remote.chatCalls.length, 0);
  const vague = service({ generateText: async () => ({ text: "I think you are refactoring." }) });
  assert.equal((await vague.instance.synthesizeEditFlow(flowRequest())).status, "empty");
  await assert.rejects(vague.instance.synthesizeEditFlow(flowRequest({ files: [{ path: "../outside.ts", diff: "x" }] })), /inside the project/u);
  await assert.rejects(vague.instance.synthesizeEditFlow(flowRequest({ files: [] })), /Invalid completion request/u);
  let calls = 0;
  const slow = service({
    timeoutMs: 80,
    generateText: (params) => {
      calls += 1;
      return new Promise((_resolve, reject) => params.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  assert.deepEqual(await slow.instance.synthesizeEditFlow(flowRequest()), { status: "failed", message: "The model did not answer within 0 s." });
  assert.equal(calls, 1);
});

const wispOverride = { providerId: "engine-personal", modelId: "orvlet/philipjohnbasile--Wisp-2-0.8B-MLX-8bit" };
const describeRequest = { workspacePath: "/tmp/project", fimFormat: "auto" } as const;

test("Wisp override uses an exact local Engine binding while the default still follows chat", async () => {
  const token = "a".repeat(64);
  const engine = await fakeModel(() => ({ text: "a + b" }));
  try {
    const resolved: string[] = [];
    const { instance, chatCalls } = service({
      currentModel: async () => ({ providerId: "chat", modelId: "large-chat" }),
      describeProvider: (providerId) => {
        resolved.push(providerId);
        return provider({ providerId, engine: providerId === wispOverride.providerId });
      },
      engineEndpoint: async () => ({ baseUrl: engine.baseUrl, token }),
    });
    assert.deepEqual(await instance.describe({ ...describeRequest, modelOverride: wispOverride }), {
      available: true, ...wispOverride, providerName: "llama.cpp", local: true, path: "fim", fimFormat: "qwen",
    });
    const result = await instance.complete(request({ modelOverride: wispOverride }));
    assert.equal(result.status, "ok");
    assert.equal(result.status === "ok" && result.modelId, wispOverride.modelId);
    assert.equal(engine.requests.length, 1);
    assert.equal(engine.requests[0]?.model, wispOverride.modelId);
    assert.equal(engine.requests[0]?.authorization, `Bearer ${token}`);
    assert.equal(engine.requests[0]?.prompt, formatFimPrompt(request().prefix, request().suffix, "qwen"));
    assert.deepEqual(resolved, [wispOverride.providerId, wispOverride.providerId]);
    assert.equal(chatCalls.length, 0);

    assert.equal((await instance.describe(describeRequest)).modelId, "large-chat");
    assert.equal((await instance.complete(request())).status, "ok");
    assert.deepEqual(chatCalls[0]?.selection, { providerId: "chat", modelId: "large-chat" });
  } finally {
    await engine.close();
  }
});

test("an override never falls back for an unknown provider and must be a strict bounded pair", async () => {
  const { instance } = service({
    currentModel: async () => { assert.fail("the override must never use the current chat selection"); },
    describeProvider: () => null,
  });
  assert.equal((await instance.describe({ ...describeRequest, modelOverride: wispOverride })).available, false);
  assert.equal((await instance.complete(request({ modelOverride: wispOverride }))).status, "unavailable");

  for (const modelOverride of [
    { modelId: "wisp" },
    { ...wispOverride, modelId: "" },
    { ...wispOverride, providerId: "x".repeat(201) },
    { ...wispOverride, modelId: "x".repeat(301) },
    { ...wispOverride, baseUrl: "http://localhost:9999" },
  ]) {
    await assert.rejects(instance.describe({ ...describeRequest, modelOverride } as never));
    await assert.rejects(instance.complete({ ...request(), modelOverride } as never));
  }
});

test("overrides still enforce the selected provider's consent, privacy filter and file checks", async () => {
  const remote = provider({ providerId: wispOverride.providerId, local: false, privacyFilter: true });
  const { instance, chatCalls } = service({ describeProvider: () => remote });
  assert.equal((await instance.describe({ ...describeRequest, modelOverride: wispOverride })).path, "chat");
  assert.equal((await instance.complete(request({ modelOverride: wispOverride, remoteConsentProviderId: "old-chat" }))).status, "needs-consent");
  assert.equal(chatCalls.length, 0);
  const allowed = { modelOverride: wispOverride, remoteConsentProviderId: wispOverride.providerId };
  assert.equal((await instance.complete(request(allowed))).status, "ok");
  assert.deepEqual(chatCalls[0]?.selection, wispOverride);
  assert.equal((await instance.complete(request({ ...allowed, fileName: ".env", path: "/tmp/project/.env" }))).status, "unavailable");
  assert.equal(chatCalls.length, 1);

  const offMac = service({
    describeProvider: () => provider({ providerId: wispOverride.providerId, engine: true }),
    engineEndpoint: async () => ({ baseUrl: "http://192.168.1.9:8080/v1", token: "a".repeat(64) }),
    fetch: async () => assert.fail("the Engine endpoint must be loopback"),
  });
  const refused = await offMac.instance.complete(request({ modelOverride: wispOverride }));
  assert.equal(refused.status, "failed");
  assert.match(refused.status === "failed" ? refused.message : "", /not a loopback address/u);
});

test("native Wisp-2.1 selections send structured greedy FIM over authenticated loopback", async (t) => {
  const engine = await fakeModel(() => ({ text: "result" }));
  t.after(() => engine.close());
  for (const modelId of ["philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX", "orvlet/philipjohnbasile--Wisp-2.1-0.5B-Fast-MLX"]) {
    const { instance } = service({ modelId, facts: provider({ engine: true }),
      engineEndpoint: async () => ({ baseUrl: engine.baseUrl, token: "test-token" }) });
    assert.equal((await instance.complete(request())).status, "ok");
    const body = engine.requests.at(-1)!;
    assert.equal(body.url, "/v1/fim/completions");
    assert.equal(body.authorization, "Bearer test-token");
    assert.equal(body.model, modelId);
    assert.equal(body.prefix, request().prefix);
    assert.equal(body.suffix, request().suffix);
    assert.equal(body.fim_format, "spm");
    assert.equal(body.single_flight, false);
    assert.equal(body.prompt, undefined);
    assert.equal(body.temperature, 0);
  }
});

test("native Wisp-2.1 SSE previews publish shaped snapshots, pass workspace_index, and fail closed without [DONE]", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-fim-stream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const targetPath = join(dir, "main.ts");
  const siblingPath = join(dir, "helper.ts");
  writeFileSync(targetPath, "export function main() { return ");
  writeFileSync(siblingPath, "export function helper(): number { return 42; }\n");

  const bodies: Array<Record<string, unknown>> = [];
  let mode: "ok" | "truncated" = "ok";
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ text: "helper(", finish_reason: null }] })}\n\n`);
      if (mode === "ok") {
        res.write(`data: ${JSON.stringify({ choices: [{ text: ");\n}", finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const modelId = "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX";
  const { instance } = service({
    modelId,
    facts: provider({ engine: true }),
    engineEndpoint: async () => ({ baseUrl, token: "stream-token" }),
  });

  const described = await instance.describe({ workspacePath: dir, fimFormat: "auto" });
  assert.equal(described.previews, true);

  const previews: string[] = [];
  const sub = instance.onDynamicCompletionPreview!("req-sse-1")((text) => previews.push(text));
  const okRes = await instance.complete(request({
    requestId: "req-sse-1",
    workspacePath: dir,
    path: targetPath,
    contextPaths: [siblingPath],
    previews: true,
  }));
  sub.dispose();
  assert.equal(okRes.status, "ok");
  if (okRes.status === "ok") assert.equal(okRes.text, "helper()");
  assert.deepEqual(previews, ["helper(", "helper()"]);
  assert.equal(bodies[0]?.stream, true);
  const wsIndex = bodies[0]?.workspace_index as { owner: string; target: string; files: Record<string, string> };
  assert.match(wsIndex.owner, /^[a-f0-9]{64}$/u);
  assert.equal(wsIndex.target, "main.ts");
  assert.equal(Object.keys(wsIndex.files).join(","), "helper.ts");

  mode = "truncated";
  const badRes = await instance.complete(request({
    requestId: "req-sse-2",
    workspacePath: dir,
    path: targetPath,
    previews: true,
  }));
  assert.equal(badRes.status, "failed");
  assert.match(badRes.status === "failed" ? badRes.message : "", /before its completion marker/u);
});

test("ASTRA-19: authenticated loopback Wisp FIM sends Authorization: Bearer, rejects redirects, and honors privacy/locality rules", async (t) => {
  const { describeCompletionProvider, resolveCompletionProviderBearerToken } = await import(
    "../src/editor-completions/completionProviderFacts.js"
  );
  const token = "wisp-serve-token-12345";
  const model = await fakeModel(() => ({ text: "a + b;\n}" }));
  t.after(() => model.close());

  const credRef = "provider:11111111-2222-3333-4444-555555555555";
  const wispProvider = {
    providerId: "wisp-fim",
    providerName: "Wisp FIM (on this Mac)",
    templateId: "wisp-fim",
    config: {
      access: { type: "api-key", credentialRef: credRef, hasApiKey: true },
      api: { type: "openai-chat-completions", baseUrl: model.baseUrl },
    },
    models: [],
  } as never;

  const facts = describeCompletionProvider([wispProvider], "wisp-fim")!;
  assert.equal(facts.local, true);
  assert.equal(facts.keyless, false);
  assert.equal(facts.bearerAuthFim, true);

  const loadCredential = async (ref: string) =>
    ref === credRef ? JSON.stringify({ schemaVersion: 1, providerId: "wisp-fim", apiKey: token }) : null;

  const { instance, chatCalls } = service({
    facts,
    modelId: "Wisp-2.1-1.5B-Pro-MLX",
    resolveBearerToken: (providerId) =>
      resolveCompletionProviderBearerToken([wispProvider], providerId, loadCredential),
  });

  const described = await instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" });
  assert.equal(described.path, "fim");
  assert.equal(described.fimFormat, "qwen");

  const ok = await instance.complete(request());
  assert.equal(ok.status, "ok");
  assert.equal(ok.status === "ok" && ok.path, "fim");
  assert.equal(ok.status === "ok" && ok.text, "a + b");
  assert.equal(chatCalls.length, 0);
  assert.equal(model.requests[0]?.url, "/v1/completions");
  assert.equal(model.requests[0]?.authorization, `Bearer ${token}`);

  // Redirect rejection with bearer auth: target never receives the request or token.
  const target = await fakeModel(() => ({ text: "must not reach" }));
  const redirecting = createServer((_req, res) => {
    res.writeHead(307, { location: `${target.baseUrl}/completions` });
    res.end();
  });
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    redirecting.closeAllConnections();
    await new Promise((resolve) => redirecting.close(resolve));
    await target.close();
  });
  const redirectBaseUrl = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/v1`;
  const redirected = service({
    facts: { ...facts, baseUrl: redirectBaseUrl },
    modelId: "Wisp-2.1-1.5B-Pro-MLX",
    resolveBearerToken: async () => token,
  });
  const redirectResult = await redirected.instance.complete(request());
  assert.equal(redirectResult.status, "failed");
  assert.equal(target.requests.length, 0, "bearer token and code must never follow a redirect");

  // Non-loopback LAN host with API key stays on chat path (never sends bearer raw FIM off-loopback).
  const lanWisp = {
    providerId: "lan-wisp",
    providerName: "LAN Wisp",
    templateId: "wisp-fim",
    config: {
      access: { type: "api-key", apiKey: token, hasApiKey: true },
      api: { type: "openai-chat-completions", baseUrl: "http://192.168.1.20:8092/v1" },
    },
    models: [],
  } as never;
  const lanFacts = describeCompletionProvider([lanWisp], "lan-wisp")!;
  assert.equal(lanFacts.bearerAuthFim, false);
  const lanService = service({
    facts: lanFacts,
    modelId: "Wisp-2.1-1.5B-Pro-MLX",
    resolveBearerToken: async () => token,
  });
  assert.equal((await lanService.instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" })).path, "chat");

  // Privacy filter on still forces chat path even for authenticated loopback Wisp FIM.
  const filteredService = service({
    facts: { ...facts, privacyFilter: true },
    modelId: "Wisp-2.1-1.5B-Pro-MLX",
    resolveBearerToken: async () => token,
  });
  assert.equal((await filteredService.instance.describe({ workspacePath: "/tmp/project", fimFormat: "auto" })).path, "chat");
});
