// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/orvlet-speculation-field-row2585.test.ts
// Row 2585 (specs/agent-profiles.md, "Generation defaults"): the agent's saved speculation setting
// travels with every Orvlet Engine request as `orvlet_speculation`, and never reaches another API.
import assert from "node:assert/strict";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { engineSpeculationRequest } from "@orvlet/shared/agent-profiles";
import { createOrvletPromptCacheEligibilityFetch } from "../src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts";

const ENGINE_BASE_URL = "http://127.0.0.1:43123/v1";
const FIELD = "orvlet_speculation";

async function sentBody(input: {
  providerId: string;
  baseURL: string;
  body: Record<string, unknown>;
  speculation?: "auto" | "off" | "self";
}): Promise<Record<string, unknown>> {
  let sent: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (request, init) => {
    const text = typeof init?.body === "string" ? init.body : request instanceof Request ? await request.text() : "{}";
    sent = JSON.parse(text) as Record<string, unknown>;
    return new Response(null, { status: 204 });
  };
  const requestFetch = createOrvletPromptCacheEligibilityFetch({ fetch, providerId: input.providerId, baseURL: input.baseURL });
  const request = new Request(`${input.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input.body),
  });
  await runWithModelInvocationContext(
    input.speculation ? { engineSpeculationRequest: input.speculation } : {},
    () => requestFetch(request),
  );
  assert.ok(sent, "the request reaches the injected transport");
  return sent;
}

test("row 2585: the agent's saved setting maps to the engine's per-request value", () => {
  assert.equal(engineSpeculationRequest("off"), "off");
  assert.equal(engineSpeculationRequest("self"), "self");
  assert.equal(engineSpeculationRequest("auto"), "auto");
  // A strategy whose weights belong to the load keeps the load's choice.
  assert.equal(engineSpeculationRequest("mtp"), "auto");
  assert.equal(engineSpeculationRequest("dflash2"), "auto");
  assert.equal(engineSpeculationRequest("dspark"), "auto");
  assert.equal(engineSpeculationRequest(undefined), undefined);
});

test("row 2585: the setting is sent to the Orvlet Engine", async () => {
  const off = await sentBody({ providerId: "orvlet-engine", baseURL: ENGINE_BASE_URL, body: { model: "m" }, speculation: "off" });
  assert.equal(off[FIELD], "off");
  const self = await sentBody({ providerId: "orvlet-engine", baseURL: ENGINE_BASE_URL, body: { model: "m" }, speculation: "self" });
  assert.equal(self[FIELD], "self");
});

test("row 2585: without a setting the field is absent, and it never reaches another provider", async () => {
  const none = await sentBody({ providerId: "orvlet-engine", baseURL: ENGINE_BASE_URL, body: { model: "m" } });
  assert.equal(FIELD in none, false);
  const other = await sentBody({ providerId: "fixture", baseURL: "http://127.0.0.1:1234/v1", body: { model: "m" }, speculation: "self" });
  assert.equal(FIELD in other, false);
  const staleBody = await sentBody({ providerId: "fixture", baseURL: "http://127.0.0.1:1234/v1", body: { model: "m", [FIELD]: "self" } });
  assert.equal(FIELD in staleBody, false);
});
