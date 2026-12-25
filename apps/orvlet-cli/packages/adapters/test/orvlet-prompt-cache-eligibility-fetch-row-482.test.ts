// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/orvlet-prompt-cache-eligibility-fetch-row-482.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { createOrvletPromptCacheEligibilityFetch } from "../src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts";

const ENGINE_BASE_URL = "http://127.0.0.1:43123/v1";
const ELIGIBILITY_FIELD = "orvlet_prompt_cache_eligible";

async function patchedBody(input: {
  readonly providerId: string;
  readonly baseURL: string;
  readonly body: Record<string, unknown>;
  readonly cachePersistenceAllowed?: boolean;
}): Promise<Record<string, unknown>> {
  let sentBody: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (request, init) => {
    const text =
      typeof init?.body === "string"
        ? init.body
        : request instanceof Request
          ? await request.text()
          : "{}";
    sentBody = JSON.parse(text) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestFetch = createOrvletPromptCacheEligibilityFetch({
    fetch,
    providerId: input.providerId,
    baseURL: input.baseURL,
  });
  const request = new Request(`${input.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input.body),
  });
  const invoke = () => requestFetch(request);
  if (input.cachePersistenceAllowed === undefined) {
    await invoke();
  } else {
    await runWithModelInvocationContext(
      { cachePersistenceAllowed: input.cachePersistenceAllowed },
      invoke,
    );
  }
  assert.ok(sentBody, "the request reaches the injected transport");
  return sentBody;
}

test("an eligible persisted request receives the private Engine eligibility field", async () => {
  const body = await patchedBody({
    providerId: "orvlet-engine",
    baseURL: ENGINE_BASE_URL,
    body: { model: "mlx-local" },
    cachePersistenceAllowed: true,
  });

  assert.equal(body[ELIGIBILITY_FIELD], true);
});

test("missing or false runtime eligibility overrides a model body option", async () => {
  const explicitlyFalse = await patchedBody({
    providerId: "orvlet-engine",
    baseURL: ENGINE_BASE_URL,
    body: { model: "mlx-local", [ELIGIBILITY_FIELD]: true },
    cachePersistenceAllowed: false,
  });
  const missingContext = await patchedBody({
    providerId: "orvlet-engine",
    baseURL: ENGINE_BASE_URL,
    body: { model: "mlx-local", [ELIGIBILITY_FIELD]: true },
  });

  assert.equal(explicitlyFalse[ELIGIBILITY_FIELD], false);
  assert.equal(missingContext[ELIGIBILITY_FIELD], false);
});

test("private eligibility is stripped from third-party and unvalidated endpoints", async () => {
  const thirdPartyLocal = await patchedBody({
    providerId: "user-local",
    baseURL: ENGINE_BASE_URL,
    body: { model: "third-party", [ELIGIBILITY_FIELD]: true },
    cachePersistenceAllowed: true,
  });
  const spoofedEngine = await patchedBody({
    providerId: "orvlet-engine",
    baseURL: "https://api.example.invalid/v1",
    body: { model: "external", [ELIGIBILITY_FIELD]: true },
    cachePersistenceAllowed: true,
  });

  assert.equal(ELIGIBILITY_FIELD in thirdPartyLocal, false);
  assert.equal(ELIGIBILITY_FIELD in spoofedEngine, false);
});

const ONE_SHOT_FIELD = "orvlet_one_shot";

async function oneShotBody(input: {
  readonly providerId: string;
  readonly baseURL: string;
  readonly body: Record<string, unknown>;
  readonly context: { oneShotSideRequest?: boolean };
}): Promise<Record<string, unknown>> {
  let sent: Record<string, unknown> | undefined;
  const requestFetch = createOrvletPromptCacheEligibilityFetch({
    fetch: async (_request, init) => {
      sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(null, { status: 204 });
    },
    providerId: input.providerId,
    baseURL: input.baseURL,
  });
  await runWithModelInvocationContext(input.context, () =>
    requestFetch(`${input.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify(input.body),
    }),
  );
  assert.ok(sent);
  return sent;
}

test("a side request to the Engine carries orvlet_one_shot: true", async () => {
  const body = await oneShotBody({
    providerId: "orvlet-engine",
    baseURL: ENGINE_BASE_URL,
    body: { model: "mlx-local" },
    context: { oneShotSideRequest: true, cachePersistenceAllowed: true } as never,
  });
  assert.equal(body[ONE_SHOT_FIELD], true);
});

test("an agent step to the Engine never carries orvlet_one_shot, even if the body claims it", async () => {
  const step = await oneShotBody({
    providerId: "orvlet-engine",
    baseURL: ENGINE_BASE_URL,
    body: { model: "mlx-local", [ONE_SHOT_FIELD]: true },
    context: { cachePersistenceAllowed: true },
  });
  assert.equal(ONE_SHOT_FIELD in step, false);
});

test("other providers and spoofed endpoints never receive orvlet_one_shot", async () => {
  for (const [providerId, baseURL] of [
    ["user-local", ENGINE_BASE_URL],
    ["orvlet-engine", "https://api.example.invalid/v1"],
    ["openai", "https://api.openai.com/v1"],
  ] as const) {
    const body = await oneShotBody({
      providerId,
      baseURL,
      body: { model: "m", [ONE_SHOT_FIELD]: true },
      context: { oneShotSideRequest: true },
    });
    assert.equal(ONE_SHOT_FIELD in body, false, `${providerId} ${baseURL}`);
  }
  const plain = await oneShotBody({
    providerId: "openai",
    baseURL: "https://api.openai.com/v1",
    body: { model: "m" },
    context: { oneShotSideRequest: true },
  });
  assert.equal(ONE_SHOT_FIELD in plain, false);
});
