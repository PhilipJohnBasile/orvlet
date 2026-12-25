// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/externalAgents.test.ts
// specs/external-agents.md: the draft agent choice, what a send to an external task carries, and the
// approval title that names the agent.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import { withPermissionActor } from "../src/lib/permissionPresentation.js";
import { readDraftExternalAgent, useDraftExternalAgentStore } from "../src/store/draftExternalAgentStore.js";
import { sendExternalAgentText } from "../src/v4/externalAgentSend.js";

function ack(result?: unknown): CommandAck {
  return { commandId: `cmd-${Math.random()}`, status: "accepted", ...(result ? { result } : {}) } as CommandAck;
}

test("the draft choice is per workspace and cleared back to Orvlet", () => {
  const store = useDraftExternalAgentStore.getState();
  store.choose("/work/a", { agentId: "codex", title: "Codex", useWorktree: true });
  assert.deepEqual(readDraftExternalAgent("/work/a"), { agentId: "codex", title: "Codex", useWorktree: true });
  assert.equal(readDraftExternalAgent("/work/b"), undefined);
  const revision = useDraftExternalAgentStore.getState().revisionByWorkspaceKey["/work/a"];
  store.choose("/work/a", null);
  assert.equal(readDraftExternalAgent("/work/a"), undefined);
  assert.ok((useDraftExternalAgentStore.getState().revisionByWorkspaceKey["/work/a"] ?? 0) > (revision ?? 0));
});

test("a new external task is created with the agent and its first input, without a model or profile", async () => {
  const calls: Array<{ type: string; payload: Record<string, unknown>; target: string | null }> = [];
  let created: string | undefined;
  const result = await sendExternalAgentText({
    text: "Fix the tests",
    attachments: [],
    sessionId: null,
    workspaceKey: "/work/a",
    draftChoice: { agentId: "claude-code", title: "Claude Code", useWorktree: true },
    dispatchCommand: async (type, payload, target) => {
      calls.push({ type, payload, target });
      return ack({ type: "createSession", sessionId: "sess_1" });
    },
    onDraftCreated: (sessionId) => {
      created = sessionId;
    },
  });
  assert.equal(result, "sent");
  assert.equal(created, "sess_1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "createSession");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0]?.payload)), {
    workspaceId: "/work/a",
    externalAgent: { id: "claude-code", worktree: true },
    firstInput: { text: "Fix the tests" },
  });
});

test("a message to an existing external task is plain text, and a rejection is an error", async () => {
  const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
  await sendExternalAgentText({
    text: "Now run them",
    attachments: [],
    sessionId: "sess_1",
    workspaceKey: "/work/a",
    dispatchCommand: async (type, payload) => {
      calls.push({ type, payload });
      return ack();
    },
    onDraftCreated: () => assert.fail("no task is created"),
  });
  assert.deepEqual(calls, [{ type: "sendText", payload: { text: "Now run them" } }]);
  await assert.rejects(
    sendExternalAgentText({
      text: "x",
      attachments: [],
      sessionId: "sess_1",
      workspaceKey: "/work/a",
      dispatchCommand: async () => ({ commandId: "c", status: "rejected", reasonCode: "fault.x" }) as CommandAck,
      onDraftCreated: () => undefined,
    }),
    /fault\.x/u,
  );
});

test("approval titles name the external agent instead of Orvlet", () => {
  assert.equal(
    withPermissionActor(enUS["permission.title.shell"]!, "Claude Code"),
    "Allow Claude Code to run a shell command?",
  );
  assert.equal(withPermissionActor(enUS["permission.title.shell"]!, undefined), enUS["permission.title.shell"]);
  assert.equal(withPermissionActor("Permission required", "Codex"), "Permission required");
});

test("every external agent message is English and defined", () => {
  for (const id of [
    "externalAgents.trigger",
    "externalAgents.notInstalled",
    "externalAgents.worktree",
    "externalAgents.manage",
    "settings.codingAgents.title",
    "settings.codingAgents.description",
  ]) {
    assert.ok(enUS[id], id);
  }
});

test("an existing opted-in external task carries its frozen permission mode", async () => {
  const calls: Record<string, unknown>[] = [];
  await sendExternalAgentText({
    text: "Write the file",
    mode: "edit",
    attachments: [],
    sessionId: "sess_1",
    workspaceKey: "/work/a",
    dispatchCommand: async (_type, payload) => { calls.push(payload); return ack(); },
    onDraftCreated: () => assert.fail("no task is created"),
  });
  assert.deepEqual(calls, [{ text: "Write the file", mode: "edit" }]);
});
