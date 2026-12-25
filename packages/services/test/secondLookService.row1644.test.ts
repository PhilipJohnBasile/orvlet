// Run with: pnpm exec tsx --test packages/services/test/secondLookService.row1644.test.ts
// Row 1644 (specs/second-look.md, "Host, setting and note"): off by default; a finished turn of an
// enabled project produces one note through generateWorkspaceText without tools; a returned tool
// call is refused; dismiss; turning it off aborts and clears; a disabled project is never read.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletTaskIndexTerminalEvent } from "../src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { createSecondLookService, type SecondLookState } from "../src/second-look/secondLookService.ts";
import { assistantMessage, bash, createFakeHistoryAgent, SELECTION, userMessage } from "./historyHostFakes.ts";

const editWithoutTests = {
  sessionId: "ses_edit",
  title: "Change upload",
  createdAt: 1,
  updatedAt: 2,
  messages: [
    userMessage("u0", "an earlier request", 0),
    assistantMessage([{ type: "text", text: "Earlier answer." }]),
    userMessage("u1", "make uploads retry", 1),
    assistantMessage([
      { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "src/upload.ts" } } },
      { type: "text", text: "Done: uploads retry now." },
    ]),
  ],
};
const clean = {
  sessionId: "ses_clean",
  title: "Clean",
  createdAt: 1,
  updatedAt: 2,
  messages: [userMessage("u2", "fix it", 1), assistantMessage([{ type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "src/a.ts" } } }, bash("pnpm test", "completed"), { type: "text", text: "Fixed and tested." }])],
};

async function fixture(t: test.TestContext, replies: Array<string | { text: string; toolCalls?: unknown[] }>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-second-look-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = new Emitter<OrvletTaskIndexTerminalEvent>();
  const agent = createFakeHistoryAgent([editWithoutTests, clean], replies);
  const service = createSecondLookService({
    settingsPath: join(dir, "second-look.json"),
    terminalEvents: events.event,
    agent: agent as never,
    readSelection: async () => SELECTION,
  });
  t.after(() => service.disposeAll());
  const states: SecondLookState[] = [];
  service.onDidChangeState((state) => states.push(state));
  const finish = async (sessionId: string, phase = "completedSuccess") => {
    events.fire({ target: { workspacePath: "/w", sessionId }, kind: "turn.completed", phase: phase as never });
    await service.whenIdle();
  };
  return { dir, agent, service, states, finish };
}

const NOTE = JSON.stringify({ note: "Source change made without running tests.", kind: "skipped-tests" });

test("off by default: a finished turn is not even read", async (t) => {
  const { agent, service, finish } = await fixture(t, [NOTE]);
  assert.deepEqual(await service.getSetting({ workspacePath: "/w" }), { enabled: false });
  await finish("ses_edit");
  assert.equal(agent.calls.readSession.length, 0);
  assert.equal(agent.calls.generate.length, 0);
});

test("an enabled project gets one note for an edit without tests, through a request without tools", async (t) => {
  const { dir, agent, service, states, finish } = await fixture(t, [NOTE]);
  assert.deepEqual(await service.setSetting({ workspacePath: "/w", enabled: true }), { enabled: true });
  assert.match(await readFile(join(dir, "second-look.json"), "utf8"), /"\/w": true/u);
  await finish("ses_edit");
  assert.deepEqual(agent.calls.readSession, [{ sessionId: "ses_edit", runtimePolicy: "existing-only" }]);
  const request = agent.calls.generate[0]!;
  assert.equal(request.tools, undefined);
  assert.equal(request.querySource, "second-look");
  const sent = JSON.stringify(request.messages);
  assert.match(sent, /make uploads retry/u);
  assert.doesNotMatch(sent, /an earlier request/u, "only the last turn is reviewed");
  const notes = (await service.getState()).notes;
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.kind, "skipped-tests");
  assert.equal(notes[0]!.taskId, "ses_edit");
  assert.deepEqual(notes[0]!.usage, { promptTokens: 120, completionTokens: 20 });
  assert.equal(states.length, 1);
  // Dismiss removes it and the same note is not shown again for that turn.
  await service.dismissNote({ noteId: notes[0]!.id });
  assert.deepEqual((await service.getState()).notes, []);
});

test("a reply that asks for a tool is refused and shows nothing; a contradicting note is dropped", async (t) => {
  const { service, finish } = await fixture(t, [
    { text: NOTE, toolCalls: [{ id: "c1", name: "Bash", arguments: "{}" }] },
    NOTE,
  ]);
  await service.setSetting({ workspacePath: "/w", enabled: true });
  await finish("ses_edit");
  assert.deepEqual((await service.getState()).notes, []);
  // Tests ran in the clean turn, so a skipped-tests note contradicts the facts.
  await finish("ses_clean");
  assert.deepEqual((await service.getState()).notes, []);
});

test("only successful turns are reviewed; turning it off aborts and clears the project's notes", async (t) => {
  const { agent, service, finish } = await fixture(t, [NOTE, NOTE]);
  await service.setSetting({ workspacePath: "/w", enabled: true });
  await finish("ses_edit", "completedInterrupted");
  assert.equal(agent.calls.generate.length, 0);
  await finish("ses_edit");
  assert.equal((await service.getState()).notes.length, 1);
  const release = agent.holdNextReply();
  const events = finish("ses_edit");
  await new Promise((resolve) => setTimeout(resolve, 10));
  await service.setSetting({ workspacePath: "/w", enabled: false });
  release();
  await events;
  assert.deepEqual((await service.getState()).notes, [], "off clears the notes and drops the late result");
  assert.deepEqual(await service.getSetting({ workspacePath: "/w" }), { enabled: false });
});
