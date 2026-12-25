import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL, orvletContextAdmissionResultSchema } from "@orvlet/shared/orvlet-engine";
import { createOrvletContextAdmission } from "../src/model/orvlet-context-admission.ts";

const response = { model: "test-model", outcome: "expanded", previousContextTokens: 32768, contextTokens: 65536, trainedContextTokens: 131072 };

test("only a Host-bound Engine gets the port, with fresh auth and bounded validated counts", async () => {
  assert.equal(createOrvletContextAdmission({ providerId: "orvlet-engine", modelId: "test-model", baseUrl: "http://127.0.0.1:9999/v1" }), undefined);
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const port = createOrvletContextAdmission({ providerId: "engine-personal", modelId: "test-model", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
    transport: (async (url, init) => { seen.push({ url: String(url), init: init! }); return Response.json(response); }) as typeof fetch })!;
  let auths = 0;
  const signal = new AbortController().signal;
  const run = () => runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt: async (input) => {
    auths++; assert.equal(input.providerId, "engine-personal"); assert.equal(input.abortSignal?.aborted, false);
    return { headersApplied: true, requestAuth: { baseUrl: `http://127.0.0.1:${43000 + auths}/v1`, apiKey: "fixture-owner-key" } };
  } }, () => port({ requiredContextTokens: 50000, abortSignal: signal }));
  assert.deepEqual(await run(), response); await run();
  assert.equal(auths, 2);
  assert.deepEqual(seen.map((call) => call.url), ["http://127.0.0.1:43001/orvlet/context/admit", "http://127.0.0.1:43002/orvlet/context/admit"]);
  assert.deepEqual(JSON.parse(seen[0]!.init.body as string), { model: "test-model", requiredContextTokens: 50000 });
  assert.equal(new Headers(seen[0]!.init.headers).get("authorization"), "Bearer fixture-owner-key");
  assert.equal(seen[0]!.init.redirect, "error");
});

test("missing auth, another model, malformed outcomes and cancellation fail closed without retries", async () => {
  let calls = 0;
  let body: unknown = { ...response, model: "wrong" };
  const port = createOrvletContextAdmission({ providerId: "p", modelId: "test-model", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
    transport: (async () => { calls++; return Response.json(body); }) as typeof fetch })!;
  await assert.rejects(port({ requiredContextTokens: 50000 }), /unavailable/);
  assert.equal(calls, 0);
  const auth = { refreshRuntimeHeadersBeforeAttempt: async () => ({ headersApplied: true, requestAuth: { baseUrl: "http://127.0.0.1:43000/v1", apiKey: "fixture" } }) };
  await assert.rejects(runWithModelInvocationContext(auth, () => port({ requiredContextTokens: 50000 })), /another model/);
  body = { ...response, contextTokens: 262144 };
  await assert.rejects(runWithModelInvocationContext(auth, () => port({ requiredContextTokens: 50000 })), /Invalid context/);
  assert.equal(calls, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runWithModelInvocationContext(auth, () => port({ requiredContextTokens: 50000, abortSignal: controller.signal })));
  assert.equal(calls, 2);
  assert.equal(orvletContextAdmissionResultSchema.safeParse({ ...response, outcome: "refused", contextTokens: 32768 }).success, false);
});

test("a stalled admission transport has a bounded deadline and external cancellation still wins", async () => {
  const port = createOrvletContextAdmission({ providerId: "p", modelId: "test-model", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
    timeoutMs: 10,
    requestDependencies: { requestAuth: { source: { resolve: async () => ({ baseUrl: "http://127.0.0.1:43000/v1", apiKey: "fixture" }) } } },
    transport: ((_url, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as typeof fetch })!;
  const keepAlive = setTimeout(() => undefined, 1000);
  try { await assert.rejects(port({ requiredContextTokens: 50000 }), { name: "TimeoutError" }); }
  finally { clearTimeout(keepAlive); }
  const controller = new AbortController();
  const pending = port({ requiredContextTokens: 50000, abortSignal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("user stopped"));
  await assert.rejects(pending, /user stopped/);
});
