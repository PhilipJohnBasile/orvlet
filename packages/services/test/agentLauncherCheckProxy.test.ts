import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { AgentLauncherProtocol, NormalizedAgentLauncherEndpoint } from "@orvlet/shared/agent-launchers";
import { createAgentLauncherCheckProxy } from "../src/agent-launchers/agentLauncherCheckProxy.js";

const challenge = "ORVLET_CHECK_0123456789abcdef0123456789abcdef";
const engineAgentKey = `orvlet-agent-${"a".repeat(64)}`;

async function start(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function endpoint(port: number, protocol: AgentLauncherProtocol): NormalizedAgentLauncherEndpoint {
  const origin = `http://127.0.0.1:${port}`;
  return { base: `${origin}/v1`, origin, path: "/v1", protocol };
}

function post(base: string, suffix: string, body: Record<string, unknown>, headers?: Record<string, string>) {
  return fetch(`${base}${suffix}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("check proxy forwards the selected request, strips credentials and witnesses the response", async (t) => {
  const received: Array<{ path: string; model?: string; authorization?: string; apiKey?: string; cookie?: string; origin?: string }> = [];
  const upstream = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { model?: string };
      received.push({
        path: request.url ?? "",
        model: parsed.model,
        authorization: request.headers.authorization,
        apiKey: request.headers["x-api-key"] as string | undefined,
        cookie: request.headers.cookie,
        origin: request.headers.origin,
      });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: challenge } }] }));
    });
  });
  const port = await start(upstream);
  t.after(() => stop(upstream));
  const proxy = await createAgentLauncherCheckProxy({ endpoint: endpoint(port, "openai-chat"), model: "qwen-test", challenge });
  t.after(() => proxy.close());

  const models = await fetch(`${proxy.endpoint.base}/models`);
  assert.equal(models.status, 200);
  assert.equal(proxy.hasVerifiedInferenceResponse(), false, "a discovery request is not an inference witness");

  const disallowedRoute = await fetch(`${proxy.endpoint.base}/admin`);
  assert.equal(disallowedRoute.status, 404, "the check proxy forwards only model-list and selected inference routes");

  const wrongModel = await post(`${proxy.endpoint.base}`, "/chat/completions", {
    model: "other-model",
    messages: [{ role: "user", content: challenge }],
  });
  assert.equal(wrongModel.status, 200);
  assert.equal(proxy.hasVerifiedInferenceResponse(), false, "a different model does not qualify");

  const response = await post(
    proxy.endpoint.base,
    "/chat/completions",
    { model: "qwen-test", messages: [{ role: "user", content: challenge }] },
    {
      authorization: "Bearer orvlet-local-no-key",
      "x-api-key": "sk-private-must-not-forward",
      cookie: "session=must-not-forward",
      origin: "http://must-not-forward.invalid",
    },
  );
  assert.equal(response.status, 200);
  assert.match(await response.text(), new RegExp(challenge));
  assert.equal(proxy.hasVerifiedInferenceResponse(), true);
  assert.equal(received.length, 3, "the discovery lookup and two explicit inference attempts were forwarded");
  assert.deepEqual(received[2], {
    path: "/v1/chat/completions",
    model: "qwen-test",
    authorization: undefined,
    apiKey: undefined,
    cookie: undefined,
    origin: undefined,
  });
});

test("check proxy recognizes only the selected inference route for each supported wire protocol", async (t) => {
  const paths = new Set<string>();
  const upstream = createServer((request, response) => {
    paths.add(request.url ?? "");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      const url = request.url ?? "";
      if (url.endsWith("/responses")) response.end(JSON.stringify({ output_text: challenge }));
      else if (url.endsWith("/messages")) response.end(JSON.stringify({ content: [{ type: "text", text: challenge }] }));
      else response.end(JSON.stringify({ choices: [{ message: { content: challenge } }] }));
    });
  });
  const port = await start(upstream);
  t.after(() => stop(upstream));

  const cases: Array<{ protocol: AgentLauncherProtocol; path: string }> = [
    { protocol: "openai-chat", path: "/chat/completions" },
    { protocol: "openai-responses", path: "/responses" },
    { protocol: "anthropic-messages", path: "/messages" },
  ];
  for (const item of cases) {
    const proxy = await createAgentLauncherCheckProxy({ endpoint: endpoint(port, item.protocol), model: "qwen-test", challenge });
    try {
      const response = await post(proxy.endpoint.base, item.path, {
        model: "qwen-test",
        input: challenge,
        messages: [{ role: "user", content: challenge }],
      });
      assert.equal(response.status, 200, item.protocol);
      await response.text();
      assert.equal(proxy.hasVerifiedInferenceResponse(), true, item.protocol);
    } finally {
      await proxy.close();
    }
  }
  assert.deepEqual([...paths].sort(), ["/v1/chat/completions", "/v1/messages", "/v1/responses"]);
});

test("check proxy witnesses a challenge split across streamed text deltas", async (t) => {
  const pieces = [challenge.slice(0, 10), challenge.slice(10, 25), challenge.slice(25)];
  const streams: Record<string, string[]> = {
    "/messages": pieces.map(
      (text) => `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}`,
    ),
    "/responses": pieces.map(
      (text) => `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
    ),
    "/chat/completions": pieces.map(
      (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    ),
  };
  const upstream = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const lines = Object.entries(streams).find(([suffix]) => (request.url ?? "").endsWith(suffix))?.[1];
      response.setHeader("content-type", "text/event-stream");
      // Split mid-line as well as mid-token: the witness must reassemble both.
      const body = `${(lines ?? []).join("\n\n")}\n\n`;
      response.write(body.slice(0, 17));
      response.end(body.slice(17));
    });
  });
  const port = await start(upstream);
  t.after(() => stop(upstream));

  const cases: Array<{ protocol: AgentLauncherProtocol; path: string }> = [
    { protocol: "openai-chat", path: "/chat/completions" },
    { protocol: "openai-responses", path: "/responses" },
    { protocol: "anthropic-messages", path: "/messages" },
  ];
  for (const item of cases) {
    const proxy = await createAgentLauncherCheckProxy({ endpoint: endpoint(port, item.protocol), model: "qwen-test", challenge });
    try {
      const response = await post(proxy.endpoint.base, item.path, {
        model: "qwen-test",
        stream: true,
        input: challenge,
        messages: [{ role: "user", content: challenge }],
      });
      assert.equal(response.status, 200, item.protocol);
      await response.text();
      assert.equal(proxy.hasVerifiedInferenceResponse(), true, `${item.protocol}: split deltas must still witness the challenge`);
    } finally {
      await proxy.close();
    }
  }
});

test("check proxy injects only a validated Engine agent key at its loopback gateway", async (t) => {
  const received: Array<{ protocol: string; authorization?: string; apiKey?: string; cookie?: string; origin?: string }> = [];
  const upstream = createServer((request, response) => {
    received.push({
      protocol: request.url?.endsWith("/messages") ? "anthropic-messages" : "openai-chat",
      authorization: request.headers.authorization,
      apiKey: request.headers["x-api-key"] as string | undefined,
      cookie: request.headers.cookie,
      origin: request.headers.origin,
    });
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => response.end(JSON.stringify({ choices: [{ message: { content: challenge } }] })));
  });
  const port = await start(upstream);
  t.after(() => stop(upstream));

  for (const protocol of ["openai-chat", "anthropic-messages"] as const) {
    const proxy = await createAgentLauncherCheckProxy({ endpoint: endpoint(port, protocol), model: "qwen-test", challenge, engineAgentKey });
    try {
      const route = protocol === "anthropic-messages" ? "/messages" : "/chat/completions";
      const response = await post(
        proxy.endpoint.base,
        route,
        { model: "qwen-test", input: challenge, messages: [{ role: "user", content: challenge }] },
        {
          authorization: "Bearer child-supplied-key",
          "x-api-key": "child-supplied-key",
          cookie: "session=child-supplied-cookie",
          origin: "http://must-not-forward.invalid",
        },
      );
      assert.equal(response.status, 200);
      await response.text();
    } finally {
      await proxy.close();
    }
  }
  assert.deepEqual(received, [
    { protocol: "openai-chat", authorization: `Bearer ${engineAgentKey}`, apiKey: undefined, cookie: undefined, origin: undefined },
    { protocol: "anthropic-messages", authorization: undefined, apiKey: engineAgentKey, cookie: undefined, origin: undefined },
  ]);
});

test("check proxy refuses an Engine key outside the validated loopback gateway", async () => {
  const upstream = endpoint(12345, "openai-chat");
  await assert.rejects(
    createAgentLauncherCheckProxy({
      endpoint: { ...upstream, origin: "http://192.168.1.10:12345", base: "http://192.168.1.10:12345/v1" },
      model: "qwen-test",
      challenge,
      engineAgentKey,
    }),
    /only be sent to its loopback \/v1 gateway/,
  );
  await assert.rejects(
    createAgentLauncherCheckProxy({ endpoint: upstream, model: "qwen-test", challenge, engineAgentKey: "child-supplied-key" }),
    /agent key is not valid/,
  );
});

test("check proxy refuses to follow redirects from the selected endpoint", async (t) => {
  const upstream = createServer((_request, response) => {
    response.writeHead(302, { location: "http://203.0.113.10/private" }).end();
  });
  const port = await start(upstream);
  t.after(() => stop(upstream));
  const proxy = await createAgentLauncherCheckProxy({ endpoint: endpoint(port, "openai-chat"), model: "qwen-test", challenge });
  t.after(() => proxy.close());

  const response = await fetch(`${proxy.endpoint.base}/models`);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
  assert.equal(proxy.hasVerifiedInferenceResponse(), false);
});
