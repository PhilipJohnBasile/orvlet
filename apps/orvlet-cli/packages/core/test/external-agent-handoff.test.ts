// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/external-agent-handoff.test.ts
// The hand-over to an external agent (specs/external-agents.md, "What the hand-over contains"):
// only the task's active branch (a rewind and a branch cut are honored), privacy filter placeholders
// for values the filter protected in this task, and the shared secret redaction.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { registerPrivacyFilterEgressGuard } from "@orvlet/shared/privacy-filter";
import { buildExternalAgentHandoff } from "../src/runtime/methods/switch-external-agent.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

function message(id: string, role: "user" | "assistant", text: string): MessageWithParts {
  return {
    info: { id, role, sessionID: "task-handoff", time: { created: 1 } },
    parts: [{ id: `${id}-part`, type: "text", text, messageID: id, sessionID: "task-handoff" }],
  } as unknown as MessageWithParts;
}

function runtimeWith(messages: MessageWithParts[], revert?: Record<string, unknown>): AgentRuntimeInternal {
  return {
    sessionId: "task-handoff",
    sessionStore: {
      getSession: async () => ({ id: "task-handoff", ...(revert ? { revert } : {}) }),
      messages: async () => messages,
    },
  } as unknown as AgentRuntimeInternal;
}

const HISTORY = [
  message("m1", "user", "Set up the project."),
  message("m2", "assistant", "Done. The API key is sk-proj-abcdefghijklmnopqrstuvwx and it lives in .env."),
  message("m3", "user", "Delete the customer table instead."),
  message("m4", "assistant", "I would drop the customer table."),
  message("m5", "user", "Write to ana.lopez@example.com about the launch."),
];

test("a rewound message is not handed over", async () => {
  const text = await buildExternalAgentHandoff(runtimeWith(HISTORY, { targetMessageID: "m3", createdMessageID: "m5" }));
  assert.ok(text);
  assert.match(text, /Set up the project\./);
  assert.doesNotMatch(text, /customer table/, "messages removed by the rewind never reach the agent");
  assert.match(text, /about the launch/, "the message created after the rewind is on the branch");

  const cut = await buildExternalAgentHandoff(
    runtimeWith(HISTORY, { targetMessageID: "m3", keptMessageIDs: ["m1"], branchCutAfterMessageID: "m4" }),
  );
  assert.ok(cut);
  assert.doesNotMatch(cut, /The API key|customer table/, "only kept messages and the new branch");
  assert.match(cut, /Set up the project\.[\s\S]*about the launch/);
});

test("secrets are redacted and privacy filter values become the task's placeholders", async () => {
  registerPrivacyFilterEgressGuard({
    protect: (sessionId, input) => {
      if (sessionId !== "task-handoff" || typeof input !== "string" || !input.includes("ana.lopez@example.com")) {
        return undefined;
      }
      return { input: input.replaceAll("ana.lopez@example.com", "[EMAIL_1]"), placeholders: ["[EMAIL_1]"] };
    },
  });
  const text = await buildExternalAgentHandoff(runtimeWith(HISTORY));
  assert.ok(text);
  assert.doesNotMatch(text, /sk-proj-abcdefghijklmnopqrstuvwx/, "the shared secret redaction applies");
  assert.doesNotMatch(text, /ana\.lopez@example\.com/);
  assert.match(text, /Write to \[EMAIL_1\] about the launch\./, "the filter's placeholder, as the cloud model saw it");
});

test("after a restart (no mapping), values a provider's filter would mask are masked anyway", async () => {
  const history = [
    message("r1", "user", "Plan Project Falcon with maria.silva@example.org."),
    message("r2", "assistant", "Noted."),
  ];
  const runtime = {
    ...runtimeWith(history),
    sessionId: "task-after-restart",
    externalAgentHandoffPrivacy: () => ({ categories: ["email"], terms: ["Project Falcon"] }),
  } as unknown as AgentRuntimeInternal;
  const text = await buildExternalAgentHandoff(runtime);
  assert.ok(text);
  assert.doesNotMatch(text, /maria\.silva@example\.org|Project Falcon/u);
  assert.match(text, /\[EMAIL_1\]/u);
  assert.match(text, /\[TERM_1\]/u);
  const unfiltered = await buildExternalAgentHandoff({ ...runtimeWith(history), sessionId: "task-plain" } as unknown as AgentRuntimeInternal);
  assert.match(unfiltered ?? "", /Project Falcon/u, "no provider has the filter on: nothing extra is masked");
});

test("a ! shell command is handed over whole or replaced whole; messages are never cut", async () => {
  const text = await buildExternalAgentHandoff(
    runtimeWith([
      message("h1", "user", `Old note ${"o".repeat(11_990)} end-of-old`),
      message("h2", "user", "!GH_TOKEN= git push --force origin main"),
      message("h3", "user", "!git status"),
    ]),
  );
  assert.ok(text);
  assert.match(text, /a shell command containing a secret/u);
  assert.doesNotMatch(text, /push --force/u);
  assert.match(text, /User: !git status/u);
  assert.doesNotMatch(text, /oooo/u, "the long older message is left out whole, not cut");
  assert.match(text, /1 message is left out whole/u);
});

test("private shell messages are never handed over", async () => {
  const privateRow = message("p1", "user", "!! cat ~/secret-notes.txt");
  (privateRow.info as unknown as Record<string, unknown>).semantics = { providerVisibility: "hidden", source: "composer_shell_private" };
  const text = await buildExternalAgentHandoff(runtimeWith([message("m1", "user", "Set up the project."), privateRow]));
  assert.ok(text);
  assert.match(text, /Set up the project\./u);
  assert.doesNotMatch(text, /secret-notes/u);
});
