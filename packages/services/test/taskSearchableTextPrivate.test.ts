// Run from packages/services with: pnpm exec tsx --test test/taskSearchableTextPrivate.test.ts
// specs/composer-context-references.md: SearchSessions shows snippets of the Host's indexed task
// text to models, so private `!!` rows are never indexed.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletSessionStateSnapshot } from "@orvlet/shared";
import { buildSearchableTextFromSnapshot } from "../src/orvlet-agent/taskSearchableText.js";

function row(id: string, role: "user" | "assistant", text: string, privateShell = false) {
  return {
    info: {
      messageId: id,
      sessionId: "sess_a",
      role,
      time: { created: 1 },
      ...(privateShell
        ? {
            semantics: {
              origin: role === "user" ? "real_user" : "agent_runtime",
              kind: role === "user" ? "user_prompt" : "assistant_response",
              source: "composer_shell_private",
              uiVisibility: "visible",
              providerVisibility: "hidden",
              transcriptVisibility: "visible",
            },
          }
        : {}),
    },
    parts: [{ id: `${id}_p`, type: "text", text }],
  };
}

test("the indexed search text leaves out private shell rows", () => {
  const snapshot = {
    messages: [
      row("m1", "user", "Shard the orders table"),
      row("m2", "assistant", "Sharded by tenant."),
      row("m3", "user", "!!cat secrets-private-marker.txt", true),
      row("m4", "assistant", "token-private-marker", true),
    ],
    projection: { target: null },
  } as unknown as OrvletSessionStateSnapshot;
  const text = buildSearchableTextFromSnapshot(snapshot);
  assert.equal(text, "Shard the orders table\nSharded by tenant.");
});

// Row 2500: completed tool results are searchable; failed, running and private rows are not.
test("the indexed search text includes completed tool output only", async () => {
  const { TASK_SEARCH_TOOL_OUTPUT_MAX_CHARS } = await import("../src/orvlet-agent/taskSearchableText.js");
  const tool = (id: string, status: string, output: string) => ({
    id: `${id}_p`,
    type: "tool",
    callId: id,
    tool: "Read",
    state: status === "completed" ? { status, input: {}, output, title: "Read", metadata: {}, time: { start: 1, end: 2 } } : { status, input: {}, error: output, time: { start: 1, end: 2 } },
  });
  const assistant = (id: string, parts: unknown[]) => ({ info: { messageId: id, sessionId: "sess_a", role: "assistant", time: { created: 1 } }, parts });
  const snapshot = {
    messages: [
      row("m1", "user", "Look at the config"),
      assistant("m2", [tool("c1", "completed", `needle-in-tool-output ${"x".repeat(TASK_SEARCH_TOOL_OUTPUT_MAX_CHARS)}tail-cut-marker`)]),
      assistant("m3", [tool("c2", "error", "error-only-marker")]),
    ],
    projection: { target: undefined },
  } as unknown as OrvletSessionStateSnapshot;
  const text = buildSearchableTextFromSnapshot(snapshot);
  assert.match(text, /needle-in-tool-output/);
  assert.doesNotMatch(text, /tail-cut-marker/);
  assert.doesNotMatch(text, /error-only-marker/);
});
