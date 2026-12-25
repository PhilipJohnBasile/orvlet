// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-append-context-and-fork-rows1856-1880.test.ts
// specs/acp.md: `_orvlet/session/append_context` (row 1856) adds items without starting a turn, and
// `_orvlet/session/fork` (row 1880) forks at an earlier message with a drop guard, against the real
// runtime with a scripted model.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let sideRequests = 0;
let hookLog = "";

before(async () => {
  model = await startFakeModel([], {
    respondWithoutTools: () => {
      sideRequests += 1;
      return undefined;
    },
  });
  home = await createAcpHome(model.port);
  hookLog = join(home.home, "hook.log");
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> '${hookLog}'; echo >> '${hookLog}'` }] }],
        },
      },
    }),
  );
});

after(async () => {
  await model.close();
  await home.cleanup();
});

async function startAgent() {
  const client = new FakeAcpClient();
  const server = runOrvletAcpAgent({
    env: { ...home.env },
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
  return {
    client,
    stop: async () => {
      client.input.end();
      await server;
    },
  };
}

const hookLines = async () => (await readFile(hookLog, "utf8").catch(() => "")).split("\n").filter((line) => line.includes("UserPromptSubmit"));
const code = (response: { error?: unknown }) => (response.error as { code: number } | undefined)?.code;

test("appended context joins the transcript and the next turn without any run, title, suggestion or prompt hook", { timeout: 120_000 }, async () => {
  const agent = await startAgent();
  try {
    const created = await agent.client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const turnRequestsBefore = model.turnRequests.length;
    const sideBefore = sideRequests;
    const hooksBefore = (await hookLines()).length;

    const appended = await agent.client.call("_orvlet/session/append_context", {
      sessionId,
      doNotRun: true,
      items: [
        { kind: "message", text: "Note from the host: the build is red since 09:00." },
        { kind: "raw", role: "assistant", text: "Acknowledged: investigating the red build." },
      ],
    });
    assert.equal(appended.error, undefined, JSON.stringify(appended.error));
    assert.equal((appended.result as { messageIds: string[] }).messageIds.length, 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(model.turnRequests.length, turnRequestsBefore, "no model request was made");
    assert.equal(sideRequests, sideBefore, "no title generation or other side request was made");
    assert.equal((await hookLines()).length, hooksBefore, "no prompt hook ran");

    // The items are in the stored transcript.
    const exported = await agent.client.call("_orvlet/session/export", { sessionId, cwd: home.workspace });
    const snapshot = JSON.stringify((exported.result as { snapshot: unknown }).snapshot);
    assert.ok(snapshot.includes("the build is red since 09:00") && snapshot.includes("investigating the red build"));
    const turns = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    assert.equal((turns.result as { turns: Array<{ preview: string }> }).turns[0]!.preview.includes("build is red"), true);

    // The next turn carries them to the model.
    model.script.push({ text: ["Looking at it now."] });
    const prompted = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "What is wrong?" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    const request = JSON.stringify(model.turnRequests.at(-1));
    assert.ok(request.includes("the build is red since 09:00"), "the message reached the model");
    assert.ok(request.includes("investigating the red build"), "the raw item reached the model");
    assert.ok(request.indexOf("build is red") < request.indexOf("What is wrong?"), "in order, before the new prompt");
    assert.equal((await hookLines()).length, hooksBefore + 1, "only the real prompt ran the prompt hook");
  } finally {
    await agent.stop();
  }
});

test("appended context survives a restart and is refused when malformed", { timeout: 120_000 }, async () => {
  const first = await startAgent();
  let sessionId: string;
  try {
    const created = await first.client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    sessionId = (created.result as { sessionId: string }).sessionId;
    const missingFlag = await first.client.call("_orvlet/session/append_context", { sessionId, doNotRun: false, items: [{ kind: "message", text: "x" }] });
    assert.equal(code(missingFlag), -32602, "doNotRun must be true");
    const empty = await first.client.call("_orvlet/session/append_context", { sessionId, doNotRun: true, items: [] });
    assert.equal(code(empty), -32602);
    const blank = await first.client.call("_orvlet/session/append_context", { sessionId, doNotRun: true, items: [{ kind: "message", text: "   " }] });
    assert.equal(code(blank), -32602);
    const unknown = await first.client.call("_orvlet/session/append_context", { sessionId: "sess_missing", doNotRun: true, items: [{ kind: "message", text: "x" }] });
    assert.equal(code(unknown), -32002);
    const ok = await first.client.call("_orvlet/session/append_context", { sessionId, doNotRun: true, items: [{ kind: "message", text: "Remember: the deploy key rotates on Friday." }] });
    assert.equal(ok.error, undefined, JSON.stringify(ok.error));
  } finally {
    await first.stop();
  }
  const second = await startAgent();
  try {
    const resumed = await second.client.call("session/resume", { sessionId, cwd: home.workspace });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    model.script.push({ text: ["Noted."] });
    const prompted = await second.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "When does it rotate?" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes("deploy key rotates on Friday"), "the appended message is in the resumed model context");
  } finally {
    await second.stop();
  }
});

test("fork at an earlier message: only the declared turn may be dropped, and the original keeps everything", { timeout: 180_000 }, async () => {
  const agent = await startAgent();
  try {
    const created = await agent.client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["Answer one."] }, { text: ["Answer two."] }, { text: ["Answer three."] });
    for (const text of ["Turn one", "Turn two", "Turn three"]) {
      const response = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    }
    const listed = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    const turns = (listed.result as { turns: Array<{ turnId: string; preview: string; messageIds: string[] }> }).turns;
    assert.deepEqual(turns.map((turn) => turn.preview), ["Turn one", "Turn two", "Turn three"]);
    const [one, two, three] = turns as [typeof turns[number], typeof turns[number], typeof turns[number]];

    // Dropping more than declared is refused with the reason.
    const tooMuch = await agent.client.call("_orvlet/session/fork", { sessionId, throughTurn: one.turnId, expectDrop: { turnIds: [three.turnId] } });
    assert.equal(code(tooMuch), -32602);
    const tooMuchError = tooMuch.error as { message: string; data: { reason: string; undeclaredTurnIds: string[] } };
    assert.equal(tooMuchError.data.reason, "unexpected_drop");
    assert.deepEqual(tooMuchError.data.undeclaredTurnIds, [two.turnId]);
    assert.match(tooMuchError.message, /would also drop turn .* not declared in expectDrop/u);
    // Declaring a turn the cut keeps is refused too.
    const kept = await agent.client.call("_orvlet/session/fork", { sessionId, throughTurn: three.turnId, expectDrop: { turnIds: [three.turnId] } });
    assert.equal((kept.error as { data: { reason: string } }).data.reason, "expected_drop_missing");
    const unknown = await agent.client.call("_orvlet/session/fork", { sessionId, atMessageId: "msg_nope", expectDrop: { turnIds: [] } });
    assert.equal((unknown.error as { data: { reason: string } }).data.reason, "unknown_message");
    const both = await agent.client.call("_orvlet/session/fork", { sessionId, atMessageId: "a", throughTurn: "b", expectDrop: { turnIds: [] } });
    assert.equal(code(both), -32602);
    const sessionsBefore = await agent.client.call("session/list", { cwd: home.workspace });
    assert.equal((sessionsBefore.result as { sessions: unknown[] }).sessions.length >= 1, true);

    // The exact drop succeeds; the fork starts with turns one and two.
    const forked = await agent.client.call("_orvlet/session/fork", { sessionId, throughTurn: two.turnId, expectDrop: { turnIds: [three.turnId] } });
    assert.equal(forked.error, undefined, JSON.stringify(forked.error));
    const result = forked.result as { sessionId: string; copiedMessageCount: number; droppedTurnIds: string[]; droppedMessageIds: string[] };
    assert.notEqual(result.sessionId, sessionId);
    assert.deepEqual(result.droppedTurnIds, [three.turnId]);
    assert.deepEqual(result.droppedMessageIds, three.messageIds);

    const resumed = await agent.client.call("session/resume", { sessionId: result.sessionId, cwd: home.workspace });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    model.script.push({ text: ["Fork answer."] });
    const prompted = await agent.client.call("session/prompt", { sessionId: result.sessionId, prompt: [{ type: "text", text: "Continue from the fork" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    const request = JSON.stringify(model.turnRequests.at(-1));
    assert.ok(request.includes("Turn one") && request.includes("Answer two."), "the fork keeps the earlier turns");
    assert.equal(request.includes("Turn three") || request.includes("Answer three."), false, "the declared turn is gone from the fork");

    // The original session was not touched.
    const exported = await agent.client.call("_orvlet/session/export", { sessionId, cwd: home.workspace });
    const original = JSON.stringify((exported.result as { snapshot: unknown }).snapshot);
    assert.ok(original.includes("Turn three") && original.includes("Answer three."), "the original keeps every message");
  } finally {
    await agent.stop();
  }
});
