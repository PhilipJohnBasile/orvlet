// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/draft-head-training-exclusion.row2765.test.ts
// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): private, ephemeral, phone-local,
// unpersisted, and privacy-filtered/redacted chats must be excluded from local draft-head corpus capture,
// and the private Engine exclusion flag must never leak to third-party or external providers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type ModelInvocationContext,
  type ModelTextExecutor,
} from "@orvlet/contracts";
import { createOrvletPromptCacheEligibilityFetch } from "../src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts";
import { withPrivacyFilter } from "../src/model/privacy-filter-executor.ts";

const ENGINE_BASE_URL = "http://127.0.0.1:43123/v1";
const EXCLUDED_FIELD = "orvlet_draft_training_excluded";

async function sendEngineBody(input: {
  readonly providerId?: string;
  readonly baseURL?: string;
  readonly body?: Record<string, unknown>;
  readonly context?: ModelInvocationContext;
}): Promise<Record<string, unknown>> {
  let sentBody: Record<string, unknown> | undefined;
  const requestFetch = createOrvletPromptCacheEligibilityFetch({
    fetch: async (_request, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(null, { status: 204 });
    },
    providerId: input.providerId ?? "orvlet-engine",
    baseURL: input.baseURL ?? ENGINE_BASE_URL,
  });
  const invoke = () =>
    requestFetch(`${input.baseURL ?? ENGINE_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input.body ?? { model: "qwen3-4b" }),
    });
  if (input.context) {
    await runWithModelInvocationContext(input.context, invoke);
  } else {
    await invoke();
  }
  assert.ok(sentBody, "request reaches injected fetch");
  return sentBody;
}

test("normal persisted non-private local chat omits orvlet_draft_training_excluded", async () => {
  const body = await sendEngineBody({
    body: { model: "qwen3-4b", [EXCLUDED_FIELD]: true },
    context: { cachePersistenceAllowed: true },
  });
  assert.equal(EXCLUDED_FIELD in body, false);
});

test("phone-local, ephemeral, unpersisted, and privacy-filtered chats set orvlet_draft_training_excluded: true", async () => {
  const phoneLocal = await sendEngineBody({
    context: { cachePersistenceAllowed: true, phoneLocalOnly: true },
  });
  const ephemeral = await sendEngineBody({
    context: { cachePersistenceAllowed: true, engineSessionWipeEligible: true },
  });
  const unpersisted = await sendEngineBody({
    context: { cachePersistenceAllowed: false },
  });
  const missingContext = await sendEngineBody({});
  const privacyFiltered = await sendEngineBody({
    context: { cachePersistenceAllowed: true, privacyFilterActive: true },
  });

  assert.equal(phoneLocal[EXCLUDED_FIELD], true);
  assert.equal(ephemeral[EXCLUDED_FIELD], true);
  assert.equal(unpersisted[EXCLUDED_FIELD], true);
  assert.equal(missingContext[EXCLUDED_FIELD], true);
  assert.equal(privacyFiltered[EXCLUDED_FIELD], true);
});

test("withPrivacyFilter marks invocation context privacyFilterActive so the Engine fetch excludes the turn", async () => {
  let observedBody: Record<string, unknown> | undefined;
  let observedFlag: boolean | undefined;
  const baseExecutor: ModelTextExecutor = {
    async generateText() {
      observedFlag = getCurrentModelInvocationContext()?.privacyFilterActive;
      observedBody = await sendEngineBody({
        context: getCurrentModelInvocationContext(),
      });
      return { text: "ok", finishReason: "stop" };
    },
    async *streamText() {
      observedFlag = getCurrentModelInvocationContext()?.privacyFilterActive;
      observedBody = await sendEngineBody({
        context: getCurrentModelInvocationContext(),
      });
      yield { type: "text-delta", text: "ok" };
      yield { type: "finish", finishReason: "stop" };
    },
  };
  const wrapped = withPrivacyFilter(baseExecutor, {
    categories: ["email"],
    terms: [],
  });

  await runWithModelInvocationContext({ cachePersistenceAllowed: true }, async () => {
    await wrapped.generateText({
      messages: [{ role: "user", content: "hello" }],
    } as never);
  });
  assert.equal(observedFlag, true);
  assert.equal(observedBody?.[EXCLUDED_FIELD], true);

  observedFlag = undefined;
  observedBody = undefined;
  await runWithModelInvocationContext({ cachePersistenceAllowed: true }, async () => {
    for await (const _chunk of wrapped.streamText({
      messages: [{ role: "user", content: "hello" }],
    } as never)) {
      // drain
    }
  });
  assert.equal(observedFlag, true);
  assert.equal(observedBody?.[EXCLUDED_FIELD], true);
});

test("orvlet_draft_training_excluded is stripped from non-Engine and external providers", async () => {
  for (const [providerId, baseURL] of [
    ["user-local", ENGINE_BASE_URL],
    ["orvlet-engine", "https://api.example.invalid/v1"],
    ["openai", "https://api.openai.com/v1"],
  ] as const) {
    const body = await sendEngineBody({
      providerId,
      baseURL,
      body: { model: "m", [EXCLUDED_FIELD]: true },
      context: { phoneLocalOnly: true },
    });
    assert.equal(EXCLUDED_FIELD in body, false, `${providerId} ${baseURL}`);
  }
});
