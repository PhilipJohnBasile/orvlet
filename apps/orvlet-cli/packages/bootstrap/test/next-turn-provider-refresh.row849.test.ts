// Row 849 review: a turn sent right after the Host saved the provider file (adding or switching an
// account, specs/provider-account-switcher.md) must be prepared from the saved file, not from the
// agent registry's previous poll; otherwise the Host refuses it with "Provider settings changed after
// this model request was prepared."
import assert from "node:assert/strict";
import test from "node:test";
import { ensureSessionModelAvailableForNextTurn } from "../src/orvlet-protocol/server-operations.js";
import type { OrvletProtocolAgentServerContext, OrvletProtocolSessionRecord } from "../src/orvlet-protocol/server-types.js";

function fixture(refresh: (reason: string) => Promise<void>) {
  const warnings: unknown[] = [];
  const context = {
    deps: { refreshProviderRegistry: refresh },
    logger: { warn: (...args: unknown[]) => warnings.push(args), info() {}, debug() {}, error() {} },
  } as unknown as OrvletProtocolAgentServerContext;
  const record = { app: {}, stateRevision: 0 } as unknown as OrvletProtocolSessionRecord;
  return { context, record, warnings };
}

test("the next turn re-reads the provider file before its model is prepared", async () => {
  // The provider file on disk already names the new account; the agent registry has not polled yet.
  const disk = { credentialRef: "provider:new-account" };
  let registry = { credentialRef: "provider:old-account" };
  const reasons: string[] = [];
  const { context, record } = fixture(async (reason) => {
    reasons.push(reason);
    registry = { ...disk };
  });
  await ensureSessionModelAvailableForNextTurn(context, record);
  assert.deepEqual(reasons, ["next-turn"]);
  assert.equal(registry.credentialRef, "provider:new-account", "the turn's model binding uses the saved account");
});

test("a failed re-read keeps the current registry and still lets the turn start", async () => {
  const { context, record, warnings } = fixture(async () => {
    throw new Error("fixture read failure");
  });
  await ensureSessionModelAvailableForNextTurn(context, record);
  assert.equal(warnings.length, 1);
});
