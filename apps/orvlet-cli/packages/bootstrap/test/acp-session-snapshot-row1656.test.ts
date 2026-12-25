// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-session-snapshot-row1656.test.ts
// specs/sdk-session-storage.md (row 1656): `_orvlet/session/export` and `_orvlet/session/import`
// against the real runtime with a scripted model; an import goes into a second agent with its own
// session database and is resumed and continued there.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

async function startAgent(sessionDb: string) {
  const client = new FakeAcpClient();
  const server = runOrvletAcpAgent({
    env: { ...home.env, ORVLET_SESSION_DB_PATH: sessionDb },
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

function replyText(client: FakeAcpClient, sessionId: string): string {
  return client
    .updates(sessionId)
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text: string }).text)
    .join("");
}

test("a session exported from one store is imported into another, resumed and continued", { timeout: 120_000 }, async () => {
  await mkdir(join(home.home, "a"), { recursive: true });
  await mkdir(join(home.home, "b"), { recursive: true });
  const first = await startAgent(join(home.home, "a", "sessions.db"));
  let snapshot: Record<string, unknown>;
  let sessionId: string;
  try {
    const created = await first.client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["First answer."] }, { text: ["Second answer."] });
    for (const text of ["Turn one", "Turn two"]) {
      const response = await first.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    }
    const exported = await first.client.call("_orvlet/session/export", { sessionId, cwd: home.workspace });
    assert.equal(exported.error, undefined, JSON.stringify(exported.error));
    snapshot = (exported.result as { snapshot: Record<string, unknown> }).snapshot;
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.sessionId, sessionId);
    assert.equal(snapshot.cwd, home.workspace);
    const serialized = JSON.stringify(snapshot);
    for (const text of ["Turn one", "Turn two", "First answer.", "Second answer."]) assert.ok(serialized.includes(text), text);

    // Another folder cannot export it.
    const otherFolder = join(home.home, "other");
    await mkdir(otherFolder, { recursive: true });
    const wrong = await first.client.call("_orvlet/session/export", { sessionId, cwd: otherFolder });
    assert.equal((wrong.error as { code: number }).code, -32002);
  } finally {
    await first.stop();
  }

  const second = await startAgent(join(home.home, "b", "sessions.db"));
  try {
    const unknown = await second.client.call("session/resume", { sessionId, cwd: home.workspace });
    assert.equal((unknown.error as { code: number }).code, -32002, "the second store does not know it yet");

    const imported = await second.client.call("_orvlet/session/import", { cwd: home.workspace, snapshot });
    assert.deepEqual(imported.result, { imported: true }, JSON.stringify(imported.error));
    const again = await second.client.call("_orvlet/session/import", { cwd: home.workspace, snapshot });
    assert.deepEqual(again.result, { imported: false });

    const loaded = await second.client.call("session/load", { sessionId, cwd: home.workspace, mcpServers: [] });
    assert.equal(loaded.error, undefined, JSON.stringify(loaded.error));
    assert.match(replyText(second.client, sessionId), /First answer\.Second answer\./u);

    model.script.push({ text: ["Third answer."] });
    const before = model.turnRequests.length;
    const response = await second.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Turn three" }] });
    assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    const request = JSON.stringify(model.turnRequests[before]);
    assert.ok(request.includes("Turn one") && request.includes("Second answer."), "the resumed turn sees the history");
  } finally {
    await second.stop();
  }
});

test("invalid snapshots are refused and nothing is written", { timeout: 60_000 }, async () => {
  const agent = await startAgent(join(home.home, "c-sessions.db"));
  try {
    const base = {
      version: 1,
      sessionId: "sess_0f6b6c1e-1111-4111-8111-111111111111",
      cwd: home.workspace,
      title: "Imported",
      createdAt: "2026-10-20T10:00:00.000Z",
      updatedAt: "2026-10-20T10:00:01.000Z",
      messages: [],
    };
    const otherFolder = join(home.home, "elsewhere");
    await mkdir(otherFolder, { recursive: true });
    const cases: unknown[] = [
      { ...base, version: 2 },
      { ...base, sessionId: "not-a-session" },
      { ...base, cwd: otherFolder },
      { ...base, extra: true },
      {
        ...base,
        messages: [{ info: { id: "msg_1", sessionID: "sess_other", role: "user", time: { created: 1 } }, parts: [] }],
      },
      {
        ...base,
        messages: [{
          info: { id: "msg_1", sessionID: base.sessionId, role: "user", time: { created: 1 } },
          parts: [{ id: "prt_1", sessionID: base.sessionId, messageID: "msg_other", type: "text" }],
        }],
      },
    ];
    for (const snapshot of cases) {
      const response = await agent.client.call("_orvlet/session/import", { cwd: home.workspace, snapshot });
      assert.equal((response.error as { code: number } | undefined)?.code, -32602, JSON.stringify(snapshot));
    }
    const listed = await agent.client.call("session/list", { cwd: home.workspace });
    assert.deepEqual((listed.result as { sessions: unknown[] }).sessions, []);
  } finally {
    await agent.stop();
  }
});
