// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-handoff-privacy.test.ts
// The hand-over's privacy options are the union of every provider that has the filter on
// (specs/external-agents.md, "What the hand-over contains"), whatever the provider's locality.
import assert from "node:assert/strict";
import test from "node:test";
import { externalAgentHandoffPrivacy } from "../src/app/external-agent-handoff-privacy.ts";

test("the union of the providers that filter; none: undefined", () => {
  assert.equal(externalAgentHandoffPrivacy({ providers: [{ config: { api: {} } }] }), undefined);
  const options = externalAgentHandoffPrivacy({
    providers: [
      { config: { api: { privacyFilter: { enabled: true, categories: ["email"], terms: ["Project Falcon"] } } } },
      { config: { api: { privacyFilter: { enabled: true, categories: ["phone"], terms: ["Acme"] } } } },
      { config: { api: { privacyFilter: { enabled: false, categories: ["ip"], terms: ["Ignored"] } } } },
    ],
  });
  assert.deepEqual([...(options?.categories ?? [])].sort(), ["email", "phone"]);
  assert.deepEqual([...(options?.terms ?? [])].sort(), ["Acme", "Project Falcon"]);
});
