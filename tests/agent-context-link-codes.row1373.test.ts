// Run with: pnpm exec tsx --test tests/agent-context-link-codes.row1373.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_CONTEXT_LINK_MAX_PENDING,
  AGENT_CONTEXT_LINK_TTL_MS,
  AgentContextLinkCodes,
  normalizeAgentContextLinkCode,
} from "../packages/desktop/src/main/messagingChannels/agentContextLink.row1373.ts";

test("link codes normalize separators and are consumed only once", () => {
  const links = new AgentContextLinkCodes({ pick: () => 0, now: () => 1_000 });
  const issued = links.issue("task-session-1", "workspace-1");
  assert.ok(issued);
  assert.equal(issued.code, "22222222");
  assert.equal(normalizeAgentContextLinkCode(" 2222-2222 "), issued.code);
  assert.deepEqual(links.consume("2222-2222"), { taskId: "task-session-1", workspace: "workspace-1" });
  assert.equal(links.consume(issued.code), null);
});

test("expired codes and malformed input fail closed", () => {
  let now = 10_000;
  const links = new AgentContextLinkCodes({ pick: () => 1, now: () => now });
  const issued = links.issue("task-session-2", "workspace-2");
  assert.ok(issued);
  assert.equal(issued.expiresAt, now + AGENT_CONTEXT_LINK_TTL_MS);
  assert.equal(normalizeAgentContextLinkCode("11111111"), null);
  now += AGENT_CONTEXT_LINK_TTL_MS;
  assert.equal(links.consume(issued.code), null);
});

test("pending code capacity is bounded and expired codes free capacity", () => {
  let now = 50_000;
  let pick = 0;
  const links = new AgentContextLinkCodes({
    now: () => now,
    pick: (max) => {
      const sequence = pick++;
      const codeNumber = Math.floor(sequence / 8);
      const position = sequence % 8;
      return Math.floor(codeNumber / max ** position) % max;
    },
  });
  const issued = Array.from({ length: AGENT_CONTEXT_LINK_MAX_PENDING }, (_, index) => links.issue(`task-${index}`, `workspace-${index}`));
  assert.equal(issued.filter(Boolean).length, AGENT_CONTEXT_LINK_MAX_PENDING);
  assert.equal(links.issue("overflow", "workspace-overflow"), null);
  now += AGENT_CONTEXT_LINK_TTL_MS;
  assert.ok(links.issue("after-expiry", "workspace-after-expiry"));
});

test("clear removes all challenges without persisting or exposing their targets", () => {
  const links = new AgentContextLinkCodes({ pick: () => 2 });
  links.issue("private-task-id", "private-workspace");
  links.clear();
  assert.equal(links.consume("44444444"), null);
});
