// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/ollama-cloud-failure.test.ts
// Ollama Cloud refusals through the real model execution stack (specs/ollama-cloud-signin-v153-row-625.md).
import assert from "node:assert/strict";
import test from "node:test";
import { generateText } from "ai";
import { ModelErrorCode, ModelFailureReason } from "@orvlet/contracts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import { classifyModelFailure } from "../src/model/failure-classifier.ts";
import {
  createOllamaCloudFailureFetch,
  OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE,
} from "../src/model/ollama-cloud-failure.ts";

const optionSpecs = { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } };
const SIGN_IN_URL = "https://ollama.com/connect?name=fixture-host&key=c3NoLWVkMjU1MTkgQUFBQWZpeHR1cmU";
const PLAN_MESSAGE =
  "This model requires a subscription or extra usage credits. Please upgrade at https://ollama.com/upgrade or add extra usage at https://ollama.com/settings to use this model.";

function model(
  transport: typeof fetch,
  input: { baseUrl?: string; providerTemplateId?: string | null; ollamaNumCtx?: number } = {},
) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "fixture-key" }),
      api: new ProviderApiConfig({
        type: "openai-chat-completions",
        baseUrl: input.baseUrl ?? "http://127.0.0.1:41434/v1",
      }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return new AiSdkModelExecution({ env: {} }, { transport })
    .bindModel({
      providerId: "ollama-fixture",
      ...(input.providerTemplateId === undefined ? {} : { providerTemplateId: input.providerTemplateId }),
      modelId: "gpt-oss:120b-cloud",
      providerConfig: created.config,
      ...(input.ollamaNumCtx === undefined ? {} : { ollamaNumCtx: input.ollamaNumCtx }),
      supportsJsonSchemaOutput: true,
      optionSpecs,
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 16 } }).model;
}

async function failureFor(
  respond: () => Response,
  input: Parameters<typeof model>[1] = { providerTemplateId: "ollama" },
): Promise<{ failure: ReturnType<typeof classifyModelFailure>; calls: number; error: unknown }> {
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls += 1;
    return respond();
  };
  try {
    await generateText({ model: model(transport, input), prompt: "hello", maxOutputTokens: 16, maxRetries: 0 });
  } catch (error) {
    return { failure: classifyModelFailure(error), calls, error };
  }
  throw new Error("The request was expected to fail.");
}

test("a signed-out Ollama server's /v1 401 becomes an actionable, non-retryable sign-in failure", async () => {
  const { failure, calls } = await failureFor(() =>
    Response.json(
      { error: { message: "unauthorized", type: "api_error", param: null, code: null } },
      { status: 401 },
    ),
  );
  assert.equal(calls, 1);
  assert.equal(failure.code, ModelErrorCode.ProviderNotConfigured);
  assert.equal(failure.reason, ModelFailureReason.AuthFailed);
  assert.equal(failure.retryable, false);
  assert.equal(failure.statusCode, 401);
  assert.equal(failure.message, OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE);
  assert.match(failure.message, /Sign in/u);
  assert.match(failure.message, /ollama signin/u);
});

test("the native /api/chat 401 with signin_url is labeled sign-in and the key-bearing URL is not repeated", async () => {
  const { failure, error } = await failureFor(
    () => Response.json({ error: "unauthorized", signin_url: SIGN_IN_URL }, { status: 401 }),
    { providerTemplateId: "ollama", ollamaNumCtx: 4096 },
  );
  assert.equal(failure.code, ModelErrorCode.ProviderNotConfigured);
  assert.equal(failure.message, OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE);
  assert.doesNotMatch(JSON.stringify(error, Object.getOwnPropertyNames(error as object)), /c3NoLWVkMjU1MTkg/u);
});

// Bodies observed verbatim from a real, never-signed-in Ollama 0.40.2 daemon on a `gpt-oss:120b-cloud`
// request (row 625 receipt, missing-easiest-first-20261009/row625): the native chat refusal carries
// neither a sign-in URL nor the lowercase spelling the scripted servers use.
test("the real Ollama 0.40.2 signed-out refusals on /api/chat and /v1 are labeled sign-in", async () => {
  const native = await failureFor(() => Response.json({ error: "Unauthorized" }, { status: 401 }), {
    providerTemplateId: "ollama",
    ollamaNumCtx: 4096,
  });
  assert.equal(native.calls, 1);
  assert.equal(native.failure.message, OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE);
  assert.equal(native.failure.retryable, false);
  const openai = await failureFor(() =>
    Response.json({ error: { message: "Unauthorized", type: "api_error", param: null, code: null } }, { status: 401 }),
  );
  assert.equal(openai.calls, 1);
  assert.equal(openai.failure.message, OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE);
  assert.equal(openai.failure.retryable, false);
});

// Row 625 gate-2 quantification: with caller retries left at their default, a signed-out
// ':cloud' turn makes exactly ONE request in total — the chat request itself, refused 401
// by the daemon — and sends no request of its own (no /api/me pre-flight, no retry). This
// is the strongest true statement about the turn; the gate's literal "no request reaches
// the double" cannot hold because the daemon owns sign-in state and any authoritative
// check is itself a daemon request (specs/ollama-cloud-signin-v153-row-625.md).
test("row 625: a signed-out cloud turn sends exactly one daemon request, is never retried, and adds no pre-flight", async () => {
  const seen: string[] = [];
  const transport: typeof fetch = async (input) => {
    seen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  };
  let error: unknown;
  try {
    await generateText({
      model: model(transport, { providerTemplateId: "ollama" }),
      prompt: "hello",
      maxOutputTokens: 16,
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, "the signed-out turn fails");
  assert.equal(seen.length, 1, `expected exactly one daemon request, saw ${JSON.stringify(seen)}`);
  assert.match(seen[0]!, /chat/u);
  assert.ok(!seen.some((url) => url.includes("/api/me")), "no hidden account pre-flight request is sent");
  const failure = classifyModelFailure(error);
  assert.equal(failure.message, OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE);
  assert.equal(failure.retryable, false);
});

test("a subscription refusal keeps Ollama's message and is terminal, not an authentication failure", async () => {
  for (const status of [402, 403]) {
    const { failure, calls } = await failureFor(() => Response.json({ error: PLAN_MESSAGE }, { status }));
    assert.equal(calls, 1);
    assert.equal(failure.code, ModelErrorCode.ModelRateLimited);
    assert.equal(failure.reason, ModelFailureReason.RateLimited);
    assert.equal(failure.retryable, false, `HTTP ${status}`);
    assert.equal(failure.message, PLAN_MESSAGE);
    assert.equal(failure.statusCode, status);
  }
});

test("an Ollama usage-limit 429 is terminal while a plain 429 keeps the shared retryable rate limit", async () => {
  const usage = await failureFor(() =>
    Response.json(
      { error: { message: "You have reached your weekly usage limit. Upgrade for more usage.", type: "api_error" } },
      { status: 429, headers: { "retry-after": "60" } },
    ),
  );
  assert.equal(usage.failure.code, ModelErrorCode.ModelRateLimited);
  assert.equal(usage.failure.retryable, false);
  assert.match(usage.failure.message, /weekly usage limit/u);

  const plain = await failureFor(() => Response.json({ error: "too many requests" }, { status: 429 }));
  assert.equal(plain.failure.code, ModelErrorCode.ModelRateLimited);
  assert.equal(plain.failure.retryable, true);
});

test("other providers and Ollama's hosted API keep the generic authentication failure", async () => {
  const openAi = await failureFor(
    () => Response.json({ error: { message: "unauthorized", type: "api_error" } }, { status: 401 }),
    { providerTemplateId: "openai", baseUrl: "http://127.0.0.1:41434/v1" },
  );
  assert.equal(openAi.failure.message, "Provider authentication failed.");

  // Ollama's hosted API refuses an API key; that is not a daemon sign-in.
  const hosted = await failureFor(
    () => Response.json({ error: "unauthorized" }, { status: 401 }),
    { providerTemplateId: "ollama", baseUrl: "https://ollama.com/v1" },
  );
  assert.equal(hosted.failure.message, "Provider authentication failed.");

  // A plan refusal from the hosted API still keeps Ollama's meaning.
  const hostedPlan = await failureFor(
    () => Response.json({ error: PLAN_MESSAGE }, { status: 403 }),
    { providerTemplateId: "ollama", baseUrl: "https://ollama.com/v1" },
  );
  assert.equal(hostedPlan.failure.message, PLAN_MESSAGE);
  assert.equal(hostedPlan.failure.retryable, false);
});

test("a 401 that Ollama did not identify as unauthorized, and unrelated 403s, are not relabeled", async () => {
  const proxy = await failureFor(() => Response.json({ error: "invalid token" }, { status: 401 }));
  assert.equal(proxy.failure.message, "Provider authentication failed.");

  const forbidden = await failureFor(() => Response.json({ error: "origin not allowed" }, { status: 403 }));
  assert.equal(forbidden.failure.message, "Provider authentication failed.");
});

test("the layer leaves successes and oversized or non-JSON refusals unread and unchanged", async () => {
  let successBodyRead = false;
  const success = new Response(
    new ReadableStream({
      pull(controller) {
        successBodyRead = true;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    }, { highWaterMark: 0 }),
    { status: 200 },
  );
  const layered = createOllamaCloudFailureFetch(async () => success, {
    providerTemplateId: "ollama",
    baseURL: "http://127.0.0.1:41434/v1",
  });
  assert.equal(await layered("http://127.0.0.1:41434/v1/chat/completions"), success);
  assert.equal(successBodyRead, false);

  const oversized = Response.json({ error: `unauthorized${" ".repeat(70 * 1024)}` }, { status: 401 });
  const oversizedLayer = createOllamaCloudFailureFetch(async () => oversized, {
    providerTemplateId: "ollama",
    baseURL: "http://127.0.0.1:41434/v1",
  });
  assert.equal(await oversizedLayer("http://127.0.0.1:41434/v1/chat/completions"), oversized);

  const text = new Response("unauthorized", { status: 401 });
  const textLayer = createOllamaCloudFailureFetch(async () => text, {
    providerTemplateId: "ollama",
    baseURL: "http://127.0.0.1:41434/v1",
  });
  assert.equal(await textLayer("http://127.0.0.1:41434/v1/chat/completions"), text);

  // Not an Ollama endpoint: the transport is returned as is.
  const transport: typeof fetch = async () => new Response(null, { status: 204 });
  assert.equal(
    createOllamaCloudFailureFetch(transport, { providerTemplateId: "openai", baseURL: "https://api.example.test/v1" }),
    transport,
  );
});
