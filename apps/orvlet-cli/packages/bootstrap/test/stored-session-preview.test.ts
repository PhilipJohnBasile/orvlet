// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/stored-session-preview.test.ts
// specs/dots.md (Activity): profiled stored sessions regain a bounded last-reply preview at cold start.
import assert from "node:assert/strict";
import test from "node:test";
import {
  STORED_PREVIEW_MAX_CHARS,
  STORED_PREVIEW_MAX_SESSIONS,
  withStoredReplyPreviews,
} from "../src/orvlet-protocol/stored-session-preview.ts";

const assistant = (text: string, synthetic = false) => ({
  info: { role: "assistant" },
  parts: [{ type: "text", text, ...(synthetic ? { synthetic: true } : {}) }],
});
const user = (text: string) => ({ info: { role: "user" }, parts: [{ type: "text", text }] });

test("profiled sessions get the last non-empty assistant text, bounded; others are not read", async () => {
  const read: string[] = [];
  const messages: Record<string, ReturnType<typeof assistant>[]> = {
    dot: [user("Report"), assistant("First reply"), assistant("   "), assistant("x".repeat(500))],
    synthetic: [assistant("Real reply"), assistant("Injected note", true)],
    broken: [],
  };
  const result = await withStoredReplyPreviews(
    [
      { sessionId: "dot", lastActivityAt: 3, agentProfile: { id: "dot", name: "Juniper" } },
      { sessionId: "synthetic", lastActivityAt: 2, agentProfile: { id: "dot", name: "Juniper" } },
      { sessionId: "broken", lastActivityAt: 1, agentProfile: { id: "dot", name: "Juniper" } },
      { sessionId: "plain", lastActivityAt: 4 },
      {
        sessionId: "live",
        lastActivityAt: 5,
        agentProfile: { id: "dot", name: "Juniper" },
        lastAssistantPreview: "kept",
      },
    ],
    async (id) => {
      read.push(id);
      if (id === "broken") throw new Error("unreadable");
      return messages[id] ?? [];
    },
  );
  assert.equal(result[0]!.lastAssistantPreview, "x".repeat(STORED_PREVIEW_MAX_CHARS));
  assert.equal(result[1]!.lastAssistantPreview, "Real reply");
  assert.equal(result[2]!.lastAssistantPreview, undefined, "an unreadable session keeps no preview");
  assert.equal(result[3]!.lastAssistantPreview, undefined);
  assert.equal(result[4]!.lastAssistantPreview, "kept");
  assert.deepEqual(read.sort(), ["broken", "dot", "synthetic"], "plain and live sessions are not read");
});

test("only the most recent profiled sessions are read", async () => {
  const read: string[] = [];
  const summaries = Array.from({ length: STORED_PREVIEW_MAX_SESSIONS + 5 }, (_, index) => ({
    sessionId: `s${index}`,
    lastActivityAt: index,
    agentProfile: { id: "dot", name: "Juniper" },
  }));
  await withStoredReplyPreviews(summaries, async (id) => {
    read.push(id);
    return [assistant("Reply")];
  });
  assert.equal(read.length, STORED_PREVIEW_MAX_SESSIONS);
  assert.ok(!read.includes("s0") && read.includes(`s${STORED_PREVIEW_MAX_SESSIONS + 4}`));
});
