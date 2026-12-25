// specs/terminal-agent-hibernation.md (row 2389): resumable agent identity and the wake notice.
import assert from "node:assert/strict";
import test from "node:test";
import { hibernatableAgentId, hibernationWakePrelude } from "@orvlet/shared";

test("only agents with a resume adapter can hibernate", () => {
  assert.equal(hibernatableAgentId("claude"), "claude-code");
  assert.equal(hibernatableAgentId("/usr/local/bin/claude-code"), "claude-code");
  assert.equal(hibernatableAgentId("codex"), "codex");
  assert.equal(hibernatableAgentId("gemini"), null);
  assert.equal(hibernatableAgentId("muse-bin-123"), null);
  assert.equal(hibernatableAgentId(null), null);
});

test("wake text names the agent and session and keeps the old output above it", () => {
  const text = hibernationWakePrelude(
    {
      id: "x",
      workspaceKey: "/w",
      cwd: "/w",
      agentId: "claude-code",
      label: "Claude Code",
      sessionId: "11111111-2222-3333-4444-555555555555",
      scrollback: "old output",
      hibernatedAt: 1_700_000_000_000,
    },
    1_700_000_060_000,
  );
  assert.match(text, /old output/u);
  assert.match(text, /Woke Claude Code \(hibernated 1 min ago\)/u);
  assert.match(text, /session 11111111-2222-3333-4444-555555555555/u);
});
