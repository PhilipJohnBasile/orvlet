// Run with: pnpm exec tsx --test packages/services/test/providerRequestAuthCredentialRef.row3073.test.ts
// Row 3073 (specs/rate-limits-and-reset.md): per-response records must name the credential that
// signed the request — a task's own account (a pin or the most-quota policy), not the provider's
// active account — so each account's quota is recorded under its own credentialRef and the
// policy never scores one account with another account's report.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletProviderRuntimeHeadersResponseSchema } from "@orvlet/shared";
import { createProviderRequestAuthResolver } from "../src/model-provider/providerRequestAuth.js";

const API_TYPE = "openai-chat-completions";
const BASE_URL = "https://limits.invalid/v1";
// Fictional references (the opaque keychain ids look like this).
const REF_ACTIVE = "provider:11111111-1111-4111-8111-111111111111"; // Account A, active
const REF_TASK = "provider:22222222-2222-4222-8222-222222222222"; // Account B, the task's own

const provider = {
  providerId: "limits",
  config: {
    api: { type: API_TYPE, baseUrl: BASE_URL },
    access: {
      credentialRef: REF_ACTIVE,
      accounts: {
        activeId: "acct-a",
        entries: [
          { id: "acct-a", name: "Account A", credentialRef: REF_ACTIVE },
          { id: "acct-b", name: "Account B", credentialRef: REF_TASK },
        ],
      },
    },
  },
} as never;

const model = { config: { enabled: true } };
const registry = {
  getProvider: (id: string) => (id === "limits" ? provider : undefined),
  getModel: (providerId: string, modelId: string) =>
    providerId === "limits" && modelId === "model-1" ? model : undefined,
};

function buildResolver(taskAccountId: string | null) {
  return createProviderRequestAuthResolver({
    start: async () => {},
    registry: registry as never,
    credentialStore: {
      load: async (ref: string) =>
        JSON.stringify({ schemaVersion: 1, providerId: "limits", apiKey: ref === REF_TASK ? "key-b" : "key-a" }),
    },
    ...(taskAccountId === null ? {} : { readTaskProviderAccount: async () => taskAccountId }),
  });
}

// The agent prepares the request against the active account; a task account may replace it.
const request = {
  requestId: "req-1",
  sessionId: "sess-1",
  providerId: "limits",
  workspace: { workspaceKey: "wk", workspacePath: "/work/project" },
  modelSelection: { providerId: "limits", modelId: "model-1" },
  credentialBinding: { credentialRef: REF_ACTIVE, apiType: API_TYPE, baseUrl: BASE_URL },
  reason: "model-request",
} as never;

test("a task with its own account gets that account's key and its credentialRef (row 3073)", async () => {
  const response = await buildResolver("acct-b")(request);
  assert.equal(response.headersApplied, true, response.errorMessage ?? "");
  assert.equal(response.requestAuth?.apiKey, "key-b");
  assert.equal(response.requestAuth?.credentialRef, REF_TASK);
  // The strict wire schema carries the reference, so the agent's rate-limit capture can label
  // the response under account B rather than the active account A.
  const parsed = orvletProviderRuntimeHeadersResponseSchema.parse(response);
  assert.equal(parsed.headersApplied ? parsed.requestAuth.credentialRef : undefined, REF_TASK);
});

test("a task without its own account follows the active account and names it", async () => {
  const response = await buildResolver(null)(request);
  assert.equal(response.headersApplied, true, response.errorMessage ?? "");
  assert.equal(response.requestAuth?.apiKey, "key-a");
  assert.equal(response.requestAuth?.credentialRef, REF_ACTIVE);
});
