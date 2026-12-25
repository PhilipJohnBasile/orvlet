// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/runner-conversation.test.ts
// specs/cloud-runner-sessions.md, "Conversation": the file a runner task carries is built from
// model-visible messages only (a private `!!` command, its Bash row and shell-only carrier rows never
// reach it) and every line, tool inputs and error text included, is redacted.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { readLocalSessionConversation } from "../../bootstrap/src/local-session-conversation.ts";
import { formatConversationForRunner } from "../src/environments/runner-conversation.ts";

const OPENAI_KEY = "sk-proj-SYNTHETICSYNTHETIC1234567890";
const GITHUB_TOKEN = "ghp_SYNTHETICSYNTHETICSYNTHETIC1234";

function semantics(role: "user" | "assistant", source: string) {
  return {
    origin: role === "user" ? "real_user" : "agent_runtime",
    kind: role === "user" ? "user_prompt" : "assistant_response",
    source,
    uiVisibility: "visible",
    providerVisibility: "hidden",
    transcriptVisibility: "visible",
  };
}

function message(id: string, role: "user" | "assistant", parts: unknown[], source?: string): MessageWithParts {
  return {
    info: { id, sessionID: "sess_a", role, time: { created: 1, completed: 2 }, ...(source ? { semantics: semantics(role, source) } : {}) },
    parts: parts.map((part, index) => ({ id: `${id}-p${index}`, sessionID: "sess_a", messageID: id, ...(part as object) })),
  } as unknown as MessageWithParts;
}

const text = (value: string) => ({ type: "text", text: value });
const bash = (command: string, status: "completed" | "error", extra: Record<string, unknown>) => ({
  type: "tool",
  tool: "Bash",
  callID: `call-${command.length}`,
  state: { status, input: { command }, ...extra },
});

const store = {
  getSession: async () => ({ id: "sess_a", title: "Fix the build", directory: "/work/app", time: { created: 1, updated: 2 } }),
  listSessions: async () => [],
  messages: async () => [
    message("m1", "user", [text("Explain the build")]),
    // A private `!!` command and its Bash row: shown to the owner only.
    message("m2", "user", [text("!!cat private-marker.txt")], "composer_shell_private"),
    message("m3", "assistant", [bash("cat private-marker.txt", "completed", { output: "PRIVATE-OUTPUT", title: "cat", metadata: {} })], "composer_shell_private"),
    // The carrier row of a shell-only `!command`.
    message("m4", "assistant", [bash("ls carrier-marker", "completed", { output: "CARRIER-OUTPUT", title: "ls", metadata: {} })], "composer_shell"),
    message("m5", "assistant", [
      text(`It uses tsc. Your key ${OPENAI_KEY} is in the config.`),
      bash(`curl -H "Authorization: Bearer ${GITHUB_TOKEN}" https://api.example.com`, "error", { error: "401" }),
      bash("gh api user", "error", { error: `401 Bad credentials for ${GITHUB_TOKEN}` }),
    ]),
  ],
};

test("private rows never reach conversation.md and every line is redacted", async () => {
  const conversation = await readLocalSessionConversation({ workingDirectory: "/work/app", sessionId: "sess_a", sessionStore: store as never });
  assert.ok(conversation);
  const file = formatConversationForRunner(conversation);
  assert.match(file, /## User\n\nExplain the build/u);
  assert.match(file, /It uses tsc\./u);
  for (const privateText of ["!!cat", "private-marker", "PRIVATE-OUTPUT", "carrier-marker", "CARRIER-OUTPUT"]) {
    assert.equal(file.includes(privateText), false, privateText);
  }
  for (const secret of [OPENAI_KEY, GITHUB_TOKEN]) assert.equal(file.includes(secret), false, secret);
  assert.match(file, /^- Tool Bash .*\[REDACTED\]/mu, "the tool input is redacted");
  assert.match(file, /^- Tool Bash \{"command":"gh api user"\} \(failed: 401 Bad credentials for \[REDACTED\]\)$/mu, "error text is redacted");
});
