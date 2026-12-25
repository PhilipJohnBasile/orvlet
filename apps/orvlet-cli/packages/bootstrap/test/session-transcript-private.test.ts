// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-transcript-private.test.ts
// specs/composer-context-references.md, "Sharing": the transcript an ACP client (another app)
// replays leaves out private `!!` rows.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts, SessionId } from "@orvlet/contracts";
import { loadSessionTranscriptFromStore } from "../src/session-transcript.ts";

function message(id: string, role: "user" | "assistant", text: string, source?: string): MessageWithParts {
  return {
    info: {
      id,
      sessionID: "sess_a",
      role,
      time: { created: 1, completed: 2 },
      ...(source
        ? {
            semantics: {
              origin: role === "user" ? "real_user" : "agent_runtime",
              kind: role === "user" ? "user_prompt" : "assistant_response",
              source,
              uiVisibility: "visible",
              providerVisibility: "hidden",
              transcriptVisibility: "visible",
            },
          }
        : {}),
    },
    parts: [{ id: `${id}-p`, sessionID: "sess_a", messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}

test("an ACP replay leaves out private rows", async () => {
  const store = {
    messages: async () => [
      message("m1", "user", "Explain the build"),
      message("m2", "user", "!!cat secrets-marker", "composer_shell_private"),
      message("m3", "assistant", "marker output", "composer_shell_private"),
      message("m4", "assistant", "It uses tsc."),
    ],
  };
  const transcript = await loadSessionTranscriptFromStore({ sessionId: "sess_a" as SessionId, sessionStore: store as never });
  const json = JSON.stringify(transcript);
  assert.ok(!json.includes("marker"), json);
  assert.ok(json.includes("Explain the build"));
});
