// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/last-model-request.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import {
  LAST_MODEL_REQUEST_MAX_BODY_CHARS,
  LAST_MODEL_REQUEST_MAX_SESSIONS,
  clearLastModelRequests,
  createLastModelRequestCaptureFetch,
  getLastModelRequest,
} from "../src/model/last-model-request.ts";
import { createModelCredentialDiagnosticRedactor } from "../src/model/model-credential-safety.ts";

const API_KEY = "sk-live-0123456789abcdefghijklmnop";

function fakeFetch() {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return new Response("{}", { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

async function send(
  sessionId: string,
  operation: string,
  body: unknown,
  options: { url?: string; headers?: Record<string, string> } = {},
) {
  const { fetch, seen } = fakeFetch();
  const capture = createLastModelRequestCaptureFetch(fetch, {
    providerId: "local-ollama",
    // As in production: the provider's headers include the client's own User-Agent and X-Title.
    redactCredentials: createModelCredentialDiagnosticRedactor({
      apiKey: API_KEY,
      headers: { "x-custom": "custom-secret-value", "User-Agent": "Orvlet/1.2.3", "X-Title": "Orvlet" },
    }),
  });
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
      "x-custom": "custom-secret-value",
      "User-Agent": "Orvlet/1.2.3",
      "X-Title": "Orvlet",
      ...options.headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
  await runWithModelInvocationContext(
    { metadata: { sessionId }, modelCall: { operation } as never },
    () => capture(options.url ?? "http://127.0.0.1:11434/v1/chat/completions", init),
  );
  return seen;
}

test("captures the wire request per session with credentials removed", async () => {
  clearLastModelRequests();
  const seen = await send(
    "s1",
    "agent_step",
    {
      model: "qwen3",
      messages: [
        { role: "system", content: "You are Orvlet." },
        { role: "user", content: `my key is ${API_KEY} and ghp_abcdefghijklmnopqrstuvwxyz123456` },
      ],
      api_key: "inline-key",
      max_tokens: 1024,
      tools: [{ name: "Read", input_schema: { type: "object", properties: { token: { type: "string" } } } }],
    },
    { url: `https://user:pw@api.example.com/v1/chat?key=${API_KEY}&stream=true` },
  );
  // The request itself is unchanged.
  assert.match(String((seen[0]!.init!.headers as Record<string, string>).Authorization), /sk-live/u);
  const record = getLastModelRequest("s1");
  assert.ok(record);
  assert.equal(record.purpose, "agent_step");
  assert.equal(record.providerId, "local-ollama");
  assert.equal(record.modelId, "qwen3");
  assert.equal(record.method, "POST");
  assert.equal(record.headers["content-type"], "application/json");
  assert.equal(record.headers.authorization, "[redacted]");
  assert.equal(record.headers["x-custom"], "[redacted]");
  // Client identification stays readable; only credentials are removed.
  assert.equal(record.headers["user-agent"], "Orvlet/1.2.3");
  assert.equal(record.headers["x-title"], "Orvlet");
  assert.doesNotMatch(record.url, /sk-live|pw@/u);
  assert.match(record.url, /stream=true/u);
  const serialized = JSON.stringify(record);
  assert.doesNotMatch(serialized, /sk-live|ghp_|inline-key|custom-secret-value/u);
  const body = record.body as Record<string, unknown>;
  assert.equal(body.api_key, "[redacted]");
  assert.equal(body.max_tokens, 1024);
  assert.match(serialized, /You are Orvlet\./u);
  assert.equal(getLastModelRequest("other"), null);
});

test("prefers the agent step; replaces media data; caps sessions", async () => {
  clearLastModelRequests();
  await send("s2", "agent_step", { model: "m", messages: [] });
  await send("s2", "session_title", { model: "m", messages: [{ role: "user", content: "title" }] });
  assert.equal(getLastModelRequest("s2")?.purpose, "agent_step");
  await send("s3", "session_title", { model: "m" });
  assert.equal(getLastModelRequest("s3")?.purpose, "session_title", "falls back to another purpose");

  const image = `data:image/png;base64,${"A".repeat(4000)}`;
  await send("s4", "agent_step", {
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: image } }] },
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(4000) } }] },
    ],
  });
  const media = JSON.stringify(getLastModelRequest("s4"));
  assert.doesNotMatch(media, /AAAAAAAA|BBBBBBBB/u);
  assert.match(media, /\[image\/png data, \d+ bytes\]/u);

  await send("big", "agent_step", JSON.stringify({ messages: "x".repeat(LAST_MODEL_REQUEST_MAX_BODY_CHARS + 10) }));
  assert.equal(getLastModelRequest("big")?.bodyTruncated, true);
  assert.equal(getLastModelRequest("big")?.bodyIsText, true);
  await send("text", "agent_step", "not json");
  assert.equal(getLastModelRequest("text")?.bodyIsText, true);

  for (let index = 0; index < LAST_MODEL_REQUEST_MAX_SESSIONS + 5; index += 1) {
    await send(`bulk-${index}`, "agent_step", { model: "m" });
  }
  assert.equal(getLastModelRequest("bulk-0"), null);
  assert.ok(getLastModelRequest(`bulk-${LAST_MODEL_REQUEST_MAX_SESSIONS + 4}`));
});

test("requests outside a session are not captured and never fail", async () => {
  clearLastModelRequests();
  const { fetch } = fakeFetch();
  const capture = createLastModelRequestCaptureFetch(fetch, { providerId: "p" });
  const response = await capture("http://127.0.0.1/v1", { method: "POST", body: "{}" });
  assert.equal(response.status, 200);
  assert.equal(getLastModelRequest(""), null);
});

test("requests sent inside a runner attempt are kept by request id, 20 per session", async () => {
  clearLastModelRequests();
  const { runWithModelAttemptRequestId } = await import("../src/model/stream-cadence.ts");
  const { LAST_MODEL_REQUEST_HISTORY_PER_SESSION, getModelRequestById } = await import("../src/model/last-model-request.ts");
  // Outside an attempt: captured as before, but not in the history.
  await send("h", "agent_step", { model: "m", messages: [{ role: "user", content: "no id" }] });
  for (let index = 0; index < LAST_MODEL_REQUEST_HISTORY_PER_SESSION + 3; index += 1) {
    await runWithModelAttemptRequestId(`req-${index}`, () =>
      send("h", index % 2 === 0 ? "agent_step" : "session_title", { model: "m", messages: [{ role: "user", content: `question ${index}` }] }),
    );
  }
  await runWithModelAttemptRequestId("req-other", () => send("other", "agent_step", { model: "m" }));
  assert.equal(getModelRequestById("h", "req-0"), null, "the oldest of the session were dropped");
  assert.equal(getModelRequestById("h", "req-2"), null);
  const kept = getModelRequestById("h", "req-3");
  assert.equal(kept?.requestId, "req-3");
  assert.equal(kept?.purpose, "session_title");
  assert.match(JSON.stringify(kept?.body), /question 3/u);
  assert.doesNotMatch(JSON.stringify(kept), /sk-live/u, "redacted like the last request");
  assert.equal(getModelRequestById("h", "req-other"), null, "another session's id is not found");
  assert.equal(getModelRequestById("other", "req-other")?.requestId, "req-other");
  // The two slots still answer without an id.
  assert.equal(getLastModelRequest("h")?.purpose, "agent_step");

  // The text budget across sessions drops the oldest records first.
  clearLastModelRequests();
  const { LAST_MODEL_REQUEST_HISTORY_MAX_CHARS } = await import("../src/model/last-model-request.ts");
  const large = "y".repeat(LAST_MODEL_REQUEST_MAX_BODY_CHARS - 100);
  const count = Math.ceil(LAST_MODEL_REQUEST_HISTORY_MAX_CHARS / LAST_MODEL_REQUEST_MAX_BODY_CHARS) + 2;
  for (let index = 0; index < count; index += 1) {
    await runWithModelAttemptRequestId(`big-${index}`, () => send(`big-session-${index}`, "agent_step", large));
  }
  assert.equal(getModelRequestById("big-session-0", "big-0"), null);
  assert.ok(getModelRequestById(`big-session-${count - 1}`, `big-${count - 1}`));
});

test("a turn's withheld tools are listed on the captured request", async () => {
  clearLastModelRequests();
  const { fetch } = fakeFetch();
  const capture = createLastModelRequestCaptureFetch(fetch, { providerId: "local-ollama" });
  await runWithModelInvocationContext(
    {
      metadata: { sessionId: "withheld-session" },
      modelCall: { operation: "agent_step" } as never,
      withheldTools: [
        { name: "Bash", reason: "Withheld for this turn." },
        { name: "mcp__db__query", reason: "Its connector is turned off for this task." },
      ],
    },
    () =>
      capture("http://127.0.0.1:11434/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "qwen3", messages: [{ role: "user", content: "hi" }], tools: [{ name: "Read" }] }),
      }),
  );
  const record = getLastModelRequest("withheld-session");
  assert.deepEqual(record?.withheldTools, [
    { name: "Bash", reason: "Withheld for this turn." },
    { name: "mcp__db__query", reason: "Its connector is turned off for this task." },
  ]);
  assert.doesNotMatch(JSON.stringify(record?.body), /"Bash"/u, "the withheld tool is not in the request body");
});
