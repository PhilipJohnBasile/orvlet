// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-execution-request-auth.row3073.test.ts
// Row 3073 (specs/rate-limits-and-reset.md): the saved credential the Host resolved for the
// request must survive the command-material projection into the agent, so the agent's
// per-response records name the account that signs, not the provider's active account.
import assert from "node:assert/strict";
import test from "node:test";
import { createModelExecutionContext } from "../src/orvlet-protocol/model-execution.js";

test("the frozen request auth keeps the signing account's credentialRef", async () => {
  const context = createModelExecutionContext({
    requestAuth: {
      apiKey: "key-b",
      credentialRef: "provider:22222222-2222-4222-8222-222222222222",
    },
  } as never);
  const authSource = context.requestDependencies?.requestAuth?.source;
  assert.ok(authSource, "the request auth reaches the agent");
  const auth = await authSource.resolve();
  assert.equal(auth.apiKey, "key-b");
  assert.equal(auth.credentialRef, "provider:22222222-2222-4222-8222-222222222222");
});

test("a request auth without a reference stays without one", async () => {
  const context = createModelExecutionContext({ requestAuth: { apiKey: "key" } } as never);
  const auth = await context.requestDependencies?.requestAuth?.source.resolve();
  assert.equal(auth?.credentialRef, undefined);
});
