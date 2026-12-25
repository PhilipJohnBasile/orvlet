// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/orvlet-engine-session-wipe-row1219.test.ts
// specs/orvlet-engine-cache-and-reasoning.md, "Session wipe": the adapter remembers, in memory only, the
// engine endpoint, bearer and prompt-cache keys a session's requests used, and asks the engine to wipe
// exactly those once when the session ends.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { createOrvletPromptCacheEligibilityFetch } from "../src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts";
import { derivePromptCacheKey } from "../src/model/prompt-cache-key.ts";
import {
  forgetAllOrvletEngineSessions,
  forgetOrvletEngineSessions,
  recordOrvletEngineSessionRequest,
  rememberedOrvletEngineSessionCount,
  wipeOrvletEngineSessionCaches,
} from "../src/model/orvlet-engine-session-wipe.ts";

const ENGINE = "http://127.0.0.1:18444";
const BEARER = "Bearer engine-token-for-this-test";

beforeEach(() => forgetAllOrvletEngineSessions());

interface Sent {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: Record<string, unknown>;
  redirect: RequestRedirect | undefined;
}

function recorder(answer: (call: Sent) => Response | Promise<Response> = () => Response.json({ memory: { kept_entries_dropped: 1 }, disk: { files: 2, bytes: 30, verified_zero: 2, failed: 0 } })) {
  const calls: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const call: Sent = {
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      redirect: init?.redirect,
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

async function modelRequest(input: {
  provider?: string;
  url?: string;
  scope: string;
  familyScope?: string;
  operation?: string;
  headers?: Record<string, string>;
  /** The runtime marks only temporary (ephemeral) sessions; default true here. */
  temporary?: boolean;
}) {
  const key = derivePromptCacheKey(input.familyScope ?? input.scope, input.operation);
  const inner = recorder(() => new Response("{}"));
  const wrapped = createOrvletPromptCacheEligibilityFetch({
    fetch: inner.fetch,
    providerId: input.provider ?? "orvlet-engine",
    baseURL: `${ENGINE}/v1`,
  });
  await runWithModelInvocationContext(
    {
      promptCacheScope: input.scope,
      ...(input.familyScope ? { promptCacheFamilyScope: input.familyScope } : {}),
      ...(input.temporary === false ? {} : { engineSessionWipeEligible: true }),
    } as never,
    () =>
      wrapped(input.url ?? `${ENGINE}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: BEARER, "Content-Type": "application/json", ...input.headers },
        body: JSON.stringify({ model: "m", prompt_cache_key: key, messages: [] }),
      }),
  );
  return key as string;
}

test("a wipe asks the engine once per remembered key with the same bearer, then forgets the session", async () => {
  const sessionKey = await modelRequest({ scope: "ses_a" });
  const titleKey = await modelRequest({ scope: "ses_a", operation: "title" });
  assert.notEqual(sessionKey, titleKey);
  await modelRequest({ scope: "ses_a" }); // repeat: still one key
  assert.equal(rememberedOrvletEngineSessionCount(), 1);

  const engine = recorder();
  const summary = await wipeOrvletEngineSessionCaches(["ses_a"], { fetch: engine.fetch });
  assert.deepEqual(
    engine.calls.map((call) => [call.url, call.method, call.body, call.headers.get("authorization"), call.redirect]),
    [
      [`${ENGINE}/orvlet/cache/wipe`, "POST", { prompt_cache_key: sessionKey }, BEARER, "error"],
      [`${ENGINE}/orvlet/cache/wipe`, "POST", { prompt_cache_key: titleKey }, BEARER, "error"],
    ],
  );
  assert.equal(summary.sessions, 1);
  assert.equal(summary.requests, 2);
  assert.equal(summary.completed, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.keptEntriesDropped, 2);
  assert.equal(summary.diskFiles, 4);
  assert.equal(summary.diskVerifiedZero, 4);
  assert.equal(rememberedOrvletEngineSessionCount(), 0, "the endpoint and bearer are forgotten");

  const again = recorder();
  const second = await wipeOrvletEngineSessionCaches(["ses_a"], { fetch: again.fetch });
  assert.equal(again.calls.length, 0, "a session that already ended asks for nothing");
  assert.equal(second.requests, 0);
});

test("a cache generation maps to its session, and only the named sessions are wiped", async () => {
  const generation = await modelRequest({ scope: "ses_gen#3" });
  const other = await modelRequest({ scope: "ses_other" });
  const engine = recorder();
  await wipeOrvletEngineSessionCaches(["ses_gen"], { fetch: engine.fetch });
  assert.deepEqual(engine.calls.map((call) => call.body.prompt_cache_key), [generation]);
  assert.equal(rememberedOrvletEngineSessionCount(), 1);
  const rest = recorder();
  await wipeOrvletEngineSessionCaches(["ses_other"], { fetch: rest.fetch });
  assert.deepEqual(rest.calls.map((call) => call.body.prompt_cache_key), [other]);
});

test("a key shared by parallel subagents belongs to the parent session", async () => {
  const family = `ses_parent\u0000subagent\u0000explorer`;
  const shared = await modelRequest({ scope: "ses_child_1", familyScope: family });
  await modelRequest({ scope: "ses_child_2", familyScope: family });
  const ownKey = await modelRequest({ scope: "ses_child_1" });
  const engine = recorder();
  await wipeOrvletEngineSessionCaches(["ses_child_1"], { fetch: engine.fetch });
  assert.deepEqual(engine.calls.map((call) => call.body.prompt_cache_key), [ownKey], "a child's own key goes with the child");
  const parent = recorder();
  await wipeOrvletEngineSessionCaches(["ses_parent"], { fetch: parent.fetch });
  assert.deepEqual(parent.calls.map((call) => call.body.prompt_cache_key), [shared], "the shared key goes with the parent");
});

test("only built-in engine loopback requests with derived keys are remembered", async () => {
  await modelRequest({ scope: "ses_cloud", provider: "openai", url: "https://api.example.com/v1/chat/completions" });
  await modelRequest({ scope: "ses_lan", url: "http://192.168.1.20:18444/v1/chat/completions" });
  await modelRequest({ scope: "ses_other_provider", provider: "ollama" });
  recordOrvletEngineSessionRequest({
    scope: "ses_free_key",
    request: `${ENGINE}/v1/chat/completions`,
    init: undefined,
    body: { prompt_cache_key: "caller-chosen-key" },
    temporary: true,
  });
  assert.equal(rememberedOrvletEngineSessionCount(), 0);
});

test("a failed or hung engine is counted, never thrown, never retried", async () => {
  await modelRequest({ scope: "ses_fail" });
  await modelRequest({ scope: "ses_fail", operation: "title" });
  let attempts = 0;
  const engine = recorder(() => {
    attempts += 1;
    if (attempts === 1) throw new Error("connection refused");
    return Response.json({ error: { code: "wipe_incomplete" }, disk: { files: 1, bytes: 5, verified_zero: 0, failed: 1 } }, { status: 500 });
  });
  const summary = await wipeOrvletEngineSessionCaches(["ses_fail"], { fetch: engine.fetch, timeoutMs: 50 });
  assert.equal(attempts, 2, "one attempt per key and no retry");
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 2);
  assert.equal(summary.diskFailed, 1);
  assert.equal(rememberedOrvletEngineSessionCount(), 0, "the bearer is forgotten even when the wipe failed");
});

test("memory is bounded", async () => {
  for (let index = 0; index < 600; index += 1) await modelRequest({ scope: `ses_bound_${index}` });
  assert.ok(rememberedOrvletEngineSessionCount() <= 512);
  for (let index = 0; index < 100; index += 1) await modelRequest({ scope: "ses_many_keys", operation: `op${index}` });
  const engine = recorder();
  await wipeOrvletEngineSessionCaches(["ses_many_keys"], { fetch: engine.fetch });
  assert.ok(engine.calls.length <= 64);
});

test("requests of ordinary sessions are never remembered", async () => {
  await modelRequest({ scope: "ses_ordinary", temporary: false });
  assert.equal(rememberedOrvletEngineSessionCount(), 0);
});

test("closing a session forgets its endpoint, bearer and keys without contacting the engine", async () => {
  await modelRequest({ scope: "ses_closed" });
  await modelRequest({ scope: "ses_closed#2" });
  await modelRequest({ scope: "ses_open" });
  forgetOrvletEngineSessions(["ses_closed"]);
  assert.equal(rememberedOrvletEngineSessionCount(), 1);
  const engine = recorder();
  await wipeOrvletEngineSessionCaches(["ses_closed"], { fetch: engine.fetch });
  assert.equal(engine.calls.length, 0, "nothing is left to wipe or to authenticate with");
});

test("all wipe requests run at once and a slow engine is abandoned at the budget", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  let arrived = 0;
  const server = createServer((request, response) => {
    arrived += 1;
    // A live but slow engine: it accepts the request and answers after 3 seconds.
    const timer = setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    }, 3_000);
    request.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    for (const operation of [undefined, "title", "memory"]) {
      recordOrvletEngineSessionRequest({
        scope: "ses_slow",
        request: "http://127.0.0.1:" + port + "/v1/chat/completions",
        init: { headers: { Authorization: BEARER } },
        body: { prompt_cache_key: derivePromptCacheKey("ses_slow", operation) },
        temporary: true,
      });
    }
    const started = Date.now();
    const summary = await wipeOrvletEngineSessionCaches(["ses_slow"], { timeoutMs: 150 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_000, "three slow requests finished within one budget, not one after another: " + elapsed + " ms");
    assert.equal(arrived, 3, "every key's request reached the engine concurrently");
    assert.equal(summary.requests, 3);
    assert.equal(summary.failed, 3, "abandoned requests are counted as failed");
    assert.equal(rememberedOrvletEngineSessionCount(), 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
