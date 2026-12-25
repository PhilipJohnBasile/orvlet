// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/session-context-fork-rows1856-1880.test.ts (from the
// repository root). specs/acp.md "Append context without a turn" and "Fork at an earlier message":
// the SDK sends the right requests and maps the answers. A tiny fake `orvlet acp` stands in for the
// agent; the agent side runs against the real runtime in
// apps/orvlet-cli/packages/bootstrap/test/acp-append-context-and-fork-rows1856-1880.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { OrvletAcpClient, OrvletAcpError, memorySessionStore, type OrvletSessionSnapshot } from "../src/index.ts";

let dir: string;
let agentScript: string;
let logFile: string;

const FAKE_AGENT = `
const fs = require("node:fs");
const readline = require("node:readline");
const log = process.env.FAKE_AGENT_LOG;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  fs.appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  const ok = (result) => write({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text, data) => write({ jsonrpc: "2.0", id: message.id, error: { code, message: text, data } });
  switch (message.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    case "session/new": return ok({ sessionId: "sess_one", modes: { currentModeId: "build" } });
    case "_orvlet/session/append_context": return ok({ messageIds: message.params.items.map((_, index) => "msg_" + index) });
    case "_orvlet/session/list_turns": return ok({ turns: [{ turnId: "msg_t1", preview: "Turn one", messageIds: ["msg_t1", "msg_a1"] }] });
    case "_orvlet/session/fork":
      if (message.params.expectDrop.turnIds.length === 0) return fail(-32602, "Refused: the cut would also drop turn msg_t2", { reason: "unexpected_drop", undeclaredTurnIds: ["msg_t2"] });
      return ok({ sessionId: "sess_fork", copiedMessageCount: 2, droppedMessageIds: ["msg_t2", "msg_a2"], droppedTurnIds: message.params.expectDrop.turnIds });
    case "_orvlet/session/export": return ok({ snapshot: { version: 1, sessionId: message.params.sessionId, cwd: message.params.cwd, title: "t", createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:00:01.000Z", messages: [] } });
    default: return fail(-32601, "Method not found: " + message.method);
  }
});
`;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-context-"));
  agentScript = join(dir, "fake-agent.cjs");
  logFile = join(dir, "requests.log");
  await writeFile(agentScript, FAKE_AGENT);
  await writeFile(logFile, "");
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const requests = async () =>
  (await readFile(logFile, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });

test("appendContext sends the items with doNotRun and returns the message ids", async () => {
  const client = await OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile }, cwd: dir });
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    const result = await client.appendContext(sessionId, [
      { kind: "message", text: "The build is red." },
      { kind: "raw", role: "assistant", text: "Looking." },
    ]);
    assert.deepEqual(result, { messageIds: ["msg_0", "msg_1"] });
    const sent = (await requests()).find((request) => request.method === "_orvlet/session/append_context")!;
    assert.deepEqual(sent.params, {
      sessionId: "sess_one",
      doNotRun: true,
      items: [{ kind: "message", text: "The build is red." }, { kind: "raw", role: "assistant", text: "Looking." }],
    });
  } finally {
    await client.close();
  }
});

test("listTurns and forkSession pass the point to keep and the declared drop; a refusal reaches the caller with its reason", async () => {
  const client = await OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile }, cwd: dir });
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    assert.deepEqual(await client.listTurns(sessionId), [{ turnId: "msg_t1", preview: "Turn one", messageIds: ["msg_t1", "msg_a1"] }]);
    const forked = await client.forkSession(sessionId, { throughTurn: "msg_t1", expectDrop: { turnIds: ["msg_t2"] } });
    assert.deepEqual(forked, { sessionId: "sess_fork", copiedMessageCount: 2, droppedMessageIds: ["msg_t2", "msg_a2"], droppedTurnIds: ["msg_t2"] });
    const sent = (await requests()).filter((request) => request.method === "_orvlet/session/fork").at(-1)!;
    assert.deepEqual(sent.params, { sessionId: "sess_one", throughTurn: "msg_t1", expectDrop: { turnIds: ["msg_t2"] } });
    await assert.rejects(
      client.forkSession(sessionId, { atMessageId: "msg_a1", expectDrop: { turnIds: [] } }),
      (error: unknown) => error instanceof OrvletAcpError && error.code === -32602 && /would also drop turn msg_t2/u.test(error.message),
    );
  } finally {
    await client.close();
  }
});

test("with a session store, appended context and a fork are saved like a finished turn", async () => {
  const saved: OrvletSessionSnapshot[] = [];
  const store = { ...memorySessionStore(), save: async (snapshot: OrvletSessionSnapshot) => void saved.push(snapshot) };
  const client = await OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile }, cwd: dir, sessionStore: store as never });
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    await client.appendContext(sessionId, [{ kind: "message", text: "Note." }]);
    assert.deepEqual(saved.map((snapshot) => snapshot.sessionId), ["sess_one"]);
    await client.forkSession(sessionId, { throughTurn: "msg_t1", expectDrop: { turnIds: ["msg_t2"] } });
    assert.deepEqual(saved.map((snapshot) => snapshot.sessionId), ["sess_one", "sess_fork"]);
  } finally {
    await client.close();
  }
});
