// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/*.test.ts
// A Full access grant releases the pending tool call with single-allow broker semantics, but its
// recorded resolution must say "Full access granted", never "Approved once". A client answer can
// never claim the Full access label.
import assert from "node:assert/strict";
import test from "node:test";
import {
  FULL_ACCESS_GRANTED_REASON,
  v4AnswerToPermissionResponse,
} from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import {
  V4InteractionRegistry,
  type V4InteractionAnswer,
} from "../src/orvlet-protocol-v4/interaction-registry.ts";

const options = buildProtocolPermissionOptions({ toolName: "Bash", input: { command: "ls" } });

test("resolveFullAccess resolves the call as a Full access grant", async () => {
  const registry = new V4InteractionRegistry();
  let answer: V4InteractionAnswer | undefined;
  let granted = false;
  registry.register("perm_1", (value) => (answer = value), {
    sessionId: "sess_1",
    kind: "other",
    fullAccess: async () => {
      granted = true;
    },
  });
  assert.equal(await registry.resolveFullAccess("perm_1", "sess_1"), true);
  assert.equal(granted, true);
  assert.deepEqual(answer, { optionId: "allowOnce", fullAccessGranted: true });

  const response = v4AnswerToPermissionResponse(answer!, options, "Bash");
  assert.equal(response.decision, "allow");
  assert.equal(response.reason, FULL_ACCESS_GRANTED_REASON);
  assert.equal("permissionUpdates" in response, false);
});

test("a one-time approval is still reported as Approved once", () => {
  const response = v4AnswerToPermissionResponse({ optionId: "allowOnce" }, options, "Bash");
  assert.deepEqual(response, { decision: "allow", reason: "Approved once" });
});

test("a client answer cannot claim the Full access label", () => {
  const registry = new V4InteractionRegistry();
  let answer: V4InteractionAnswer | undefined;
  registry.register("perm_2", (value) => (answer = value), { sessionId: "sess_1", kind: "other" });
  assert.equal(
    registry.resolve("perm_2", { optionId: "allowOnce", fullAccessGranted: true }),
    true,
  );
  assert.deepEqual(answer, { optionId: "allowOnce" });
  assert.equal(v4AnswerToPermissionResponse(answer!, options, "Bash").reason, "Approved once");
});
