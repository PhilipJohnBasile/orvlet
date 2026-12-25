// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/ollama-cloud-cli-row625.test.ts
// `orvlet exec` on an Ollama `:cloud` model through the built CLI (specs/ollama-cloud-signin-v153-row-625.md,
// "Cloud inference failures"). A scripted loopback server speaks Ollama's OpenAI-compatible chat and
// account routes; its sign-in state stands in for the user's browser handshake on ollama.com.
// Nothing reaches the network, the user's Ollama (127.0.0.1:11434) or the user's home.
// Needs `node apps/orvlet-cli/packages/cli/scripts/build.mjs` first.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedHome, runCli } from "./headless-harness.ts";

const CLOUD_MODEL = "gpt-oss:120b-cloud";
const SIGN_IN_URL = "https://ollama.com/connect?name=fixture-host&key=c3NoLWVkMjU1MTkgZml4dHVyZQ";
const PLAN_MESSAGE =
  "This model requires a subscription or extra usage credits. Please upgrade at https://ollama.com/upgrade or add extra usage at https://ollama.com/settings to use this model.";

type Mode = "signed-out" | "plan-required" | "signed-in";

async function startOllamaCloudServer() {
  const state = { mode: "signed-out" as Mode };
  const chatRequests: Array<{ path: string; offersTools: boolean; model: unknown }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(value));
    };
    const path = request.url ?? "";
    if (path === "/v1/models" || path === "/api/tags") {
      return json(200, { object: "list", data: [{ id: CLOUD_MODEL, object: "model", owned_by: "library" }] });
    }
    if (path === "/api/me") {
      return state.mode === "signed-out"
        ? json(401, { error: "unauthorized", signin_url: SIGN_IN_URL })
        : json(200, { name: "ada", plan: state.mode === "plan-required" ? "free" : "pro" });
    }
    if (path !== "/v1/chat/completions") return json(404, { error: "404 page not found" });
    chatRequests.push({ path, offersTools: Array.isArray(body.tools) && body.tools.length > 0, model: body.model });
    // Ollama's OpenAI-compatible middleware reshapes server errors into OpenAI's error object.
    if (state.mode === "signed-out") {
      return json(401, { error: { message: "unauthorized", type: "api_error", param: null, code: null } });
    }
    if (state.mode === "plan-required") {
      return json(403, { error: { message: PLAN_MESSAGE, type: "api_error", param: null, code: null } });
    }
    const base = { id: "chatcmpl-1", created: 1, model: CLOUD_MODEL, object: "chat.completion.chunk" };
    if (!body.stream) {
      return json(200, {
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Cloud title" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Answer from the cloud model." }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The Ollama fixture has no port.");
  return {
    port: address.port,
    state,
    chatRequests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function withOllamaCloudCli(
  body: (context: {
    env: NodeJS.ProcessEnv;
    workspace: string;
    server: Awaited<ReturnType<typeof startOllamaCloudServer>>;
  }) => Promise<void>,
) {
  const server = await startOllamaCloudServer();
  const home = await createIsolatedHome();
  try {
    await writeFile(
      join(home.home, ".orvlet", "v2", "provider_config.json"),
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "ollama-loopback",
                templateId: "ollama",
                providerName: "Ollama",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key" },
                  api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${server.port}/v1` },
                  personalModelIds: [CLOUD_MODEL],
                },
              },
            ],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
          defaultModelSelection: { providerId: "ollama-loopback", modelId: CLOUD_MODEL },
        },
      }),
    );
    await body({ env: home.env, workspace: home.workspace, server });
  } finally {
    await server.close();
    await home.cleanup();
  }
}

test("a signed-out Ollama server fails the cloud turn once with the sign-in action, then works after sign-in", async () => {
  await withOllamaCloudCli(async ({ env, workspace, server }) => {
    const signedOut = await runCli(["exec", "--cwd", workspace, "Say hello"], { env, cwd: workspace });
    assert.notEqual(signedOut.code, 0, signedOut.stdout);
    const output = `${signedOut.stdout}\n${signedOut.stderr}`;
    assert.match(output, /not signed in to Ollama/u);
    assert.match(output, /Sign in/u);
    assert.match(output, /ollama signin/u);
    assert.doesNotMatch(output, /Provider authentication failed/u);
    // The key-bearing sign-in URL never reaches the transcript or the terminal.
    assert.doesNotMatch(output, /c3NoLWVkMjU1MTkg/u);
    const turnRequests = server.chatRequests.filter((request) => request.offersTools);
    assert.equal(turnRequests.length, 1, "a sign-in refusal is not retried");
    assert.equal(turnRequests[0]?.model, CLOUD_MODEL);

    // The user signs the Ollama server in through the browser; the next turn succeeds.
    server.state.mode = "signed-in";
    const signedIn = await runCli(["exec", "--cwd", workspace, "Say hello"], { env, cwd: workspace });
    assert.equal(signedIn.code, 0, signedIn.stderr);
    assert.equal(signedIn.stdout, "Answer from the cloud model.\n");
  });
});

test("a subscription refusal shows Ollama's own message once instead of an authentication failure", async () => {
  await withOllamaCloudCli(async ({ env, workspace, server }) => {
    server.state.mode = "plan-required";
    const result = await runCli(["exec", "--cwd", workspace, "Say hello"], { env, cwd: workspace });
    assert.notEqual(result.code, 0, result.stdout);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /requires a subscription or extra usage credits/u);
    assert.doesNotMatch(output, /Provider authentication failed/u);
    assert.equal(server.chatRequests.filter((request) => request.offersTools).length, 1);
  });
});
