// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/host-control-rows1763-1785-1894-1910-1902-1916.test.ts
// specs/sdk-host-control.md: the SDK side of turn handles (row 1763), typed results and caps
// (rows 1785, 1894), tool display metadata (row 1916), introspection (row 1910) and isolation
// (row 1902). A tiny fake `orvlet acp` stands in for the agent; the agent side runs against the real
// runtime in apps/orvlet-cli/packages/bootstrap/test/.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  OrvletAcpClient,
  OrvletAcpError,
  TERMINAL_REASONS,
  toolDisplayOf,
  type SessionUpdate,
} from "../src/index.ts";

const FAKE_AGENT = `
const fs = require("node:fs");
const readline = require("node:readline");
const log = process.env.FAKE_AGENT_LOG;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let nextSession = 1;
let nextTurn = 1;
const turns = new Map(); // sessionId -> { turnId, steers, finish(reason) }
const record = (entry) => fs.appendFileSync(log, JSON.stringify(entry) + "\\n");
const update = (sessionId, turnId, body) =>
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { ...body, _meta: { ...(body._meta || {}), orvlet: { ...((body._meta || {}).orvlet || {}), ...(turnId ? { turnId } : {}) } } } } });
const chunk = (sessionId, turnId, text) => update(sessionId, turnId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "session/cancel") {
    record({ method: message.method, params: message.params });
    turns.get(message.params.sessionId)?.finish("interrupted");
    return;
  }
  if (message.id === undefined) return;
  record({ method: message.method, params: message.params });
  const ok = (result) => write({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text, data) => write({ jsonrpc: "2.0", id: message.id, error: { code, message: text, data } });
  const p = message.params || {};
  switch (message.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "orvlet", version: "9.9.9" } });
    case "session/new": return ok({ sessionId: "sess_" + nextSession++, modes: { currentModeId: "build" } });
    case "_orvlet/session/context_usage": return ok({ mode: p.mode, measured: true, usedTokens: 10, windowTokens: 100, usedPercent: 0.1, autoCompactThresholdTokens: null, tokensUntilAutoCompact: null, rows: [{ id: "messages", label: "Messages", tokens: 10, percentOfWindow: 0.1 }] });
    case "_orvlet/session/capabilities": return ok({ models: [], plugins: [], pluginLoadErrors: [{ code: "bad", message: "x" }], commands: [{ name: "goal", description: "d", source: "builtin" }], subagents: [] });
    case "_orvlet/settings/effective": return ok({ cwd: p.cwd, settings: [], files: [], diagnostics: [], truncated: false });
    case "_orvlet/session/effective_configuration": return ok({ isolated: true, settingSources: [], tools: ["Read"], skills: [], mcpServers: [], mcpOnlyPassed: true, subagents: [] });
    case "_orvlet/session/steer": {
      const turn = turns.get(p.sessionId);
      if (!turn) return fail(-32600, "No turn is running in this session to steer.");
      if (p.expectedTurnId && p.expectedTurnId !== turn.turnId) return fail(-32600, "stale", { reason: "stale_turn" });
      turn.steers.push(p.text);
      chunk(p.sessionId, turn.turnId, "[steer] " + p.text);
      ok({ delivery: "joined", turnId: turn.turnId });
      return;
    }
    case "session/prompt": {
      const text = p.prompt[0].text;
      if (text === "boom") return fail(-32603, "The model request failed.", { terminalReason: "api_error" });
      if (text === "closing") return fail(-32603, "shutting down", { reason: "shutting_down" });
      const turnId = "turn_" + nextTurn++;
      const sessionId = p.sessionId;
      const finish = (reason) => {
        const turn = turns.get(sessionId);
        if (!turn) return;
        turns.delete(sessionId);
        const stopReason = reason === "interrupted" ? "cancelled" : "end_turn";
        ok({ stopReason, _meta: { orvlet: { terminalReason: reason, turnId, usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12, modelRequests: 1, toolCalls: 1, costUsd: 0.002 }, timings: { startedAt: "2026-10-24T10:00:00.000Z", endedAt: "2026-10-24T10:00:01.000Z", durationMs: 1000 }, text: "final " + sessionId, ...(reason === "interrupted" ? { partial: true } : {}), ...(p._meta && p._meta.orvlet && p._meta.orvlet.messageId ? { messageId: p._meta.orvlet.messageId } : {}), ...(p._meta && p._meta.orvlet && p._meta.orvlet.outputSchema ? { structuredOutput: { answer: "x" } } : {}) } } });
      };
      turns.set(sessionId, { turnId, steers: [], finish });
      write({ jsonrpc: "2.0", method: "_orvlet/turn/started", params: { sessionId, turnId } });
      // A late update of an earlier turn of this session must not reach this turn's handle.
      update(sessionId, "turn_old", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late of the old turn" } });
      chunk(sessionId, turnId, "start " + sessionId);
      update(sessionId, turnId, { sessionUpdate: "tool_call", toolCallId: "call_1", title: "Read note.txt", kind: "read", status: "pending", _meta: { orvlet: { tool: { displayName: "Read file", icon: "file" } } } });
      if (text === "fast") { chunk(sessionId, turnId, "done"); return finish("completed"); }
      setTimeout(() => { if (turns.has(sessionId)) { chunk(sessionId, turnId, "middle " + sessionId); } }, 80);
      setTimeout(() => { if (turns.has(sessionId) && text !== "hang") finish("completed"); }, 400);
      return;
    }
    default: return fail(-32601, "Method not found: " + message.method);
  }
});
`;

let dir: string;
let agentScript: string;
let logFile: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-host-control-"));
  agentScript = join(dir, "fake-agent.cjs");
  logFile = join(dir, "requests.log");
  await writeFile(agentScript, FAKE_AGENT);
  await writeFile(logFile, "");
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const start = () =>
  OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile }, cwd: dir });
const requests = async () =>
  (await readFile(logFile, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: Record<string, any> });
const lastRequest = async (method: string) => (await requests()).filter((request) => request.method === method).at(-1)!;
const texts = (updates: SessionUpdate[]) =>
  updates.filter((update) => update.sessionUpdate === "agent_message_chunk").map((update) => String((update.content as { text?: string }).text));

test("initialize reports the agent version", async () => {
  const client = await start();
  try {
    assert.equal(client.agentVersion, "9.9.9");
    assert.deepEqual(client.agentInfo, { name: "orvlet", version: "9.9.9" });
  } finally {
    await client.close();
  }
});

test("row 1785 and 1894: prompt sends caps, schema and message id, and returns the typed summary", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    const result = await client.prompt(sessionId, "fast", undefined, {
      caps: { maxTurns: 3, maxCostUsd: 0.5, tokenBudget: 9000 },
      outputSchema: { type: "object" },
      outputRetries: 1,
      messageId: "m-1",
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.terminalReason, "completed");
    assert.equal(result.turnId, "turn_1");
    assert.deepEqual(result.usage, { inputTokens: 5, outputTokens: 7, totalTokens: 12, modelRequests: 1, toolCalls: 1, costUsd: 0.002 });
    assert.equal(result.timings?.durationMs, 1000);
    assert.deepEqual(result.structuredOutput, { answer: "x" });
    assert.equal(result.text, "final sess_1");
    const sent = await lastRequest("session/prompt");
    assert.deepEqual(sent.params._meta, {
      orvlet: { maxTurns: 3, maxCostUsd: 0.5, tokenBudget: 9000, outputSchema: { type: "object" }, outputRetries: 1, messageId: "m-1" },
    });
    // Without options the request still asks for the rich result.
    await client.prompt(sessionId, "fast");
    assert.deepEqual((await lastRequest("session/prompt")).params._meta, { orvlet: {} });
  } finally {
    await client.close();
  }
});

test("row 1785: an error carries the terminal reason and the refusal reason", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    await assert.rejects(client.prompt(sessionId, "boom"), (error: unknown) => {
      assert.ok(error instanceof OrvletAcpError);
      assert.equal(error.terminalReason, "api_error");
      assert.equal(error.reason, undefined);
      return true;
    });
    await assert.rejects(client.prompt(sessionId, "closing"), (error: unknown) => error instanceof OrvletAcpError && error.reason === "shutting_down" && error.terminalReason === undefined);
    assert.deepEqual([...TERMINAL_REASONS], ["completed", "interrupted", "max_turns", "budget_exhausted", "api_error", "malformed_tool_use", "structured_output_retries_exhausted", "setup_failure"]);
  } finally {
    await client.close();
  }
});

test("row 1763: a turn handle streams only its turn, and concurrent turns of two sessions are routed by id", async () => {
  const client = await start();
  try {
    const one = (await client.newSession({ cwd: dir })).sessionId;
    const two = (await client.newSession({ cwd: dir })).sessionId;
    const first = client.startTurn(one, "slow");
    const second = client.startTurn(two, "slow");
    assert.notEqual(await first.started(), await second.started(), "each turn has its own id");
    const seenOne: string[] = [];
    const seenTwo: string[] = [];
    await Promise.all([
      (async () => { for await (const update of first.events()) seenOne.push(...texts([update])); })(),
      (async () => { for await (const update of second.events()) seenTwo.push(...texts([update])); })(),
    ]);
    assert.deepEqual(seenOne, [`start ${one}`, `middle ${one}`]);
    assert.deepEqual(seenTwo, [`start ${two}`, `middle ${two}`]);
    const [resultOne, resultTwo] = await Promise.all([first.result(), second.result()]);
    assert.equal(resultOne.text, `final ${one}`);
    assert.equal(resultTwo.text, `final ${two}`);
    assert.equal(resultOne.status, "completed");
    assert.equal(resultOne.usage?.totalTokens, 12);
    assert.ok(resultOne.items.every((item) => item.sessionId === one && !JSON.stringify(item).includes("late of the old turn")));
    assert.ok(resultOne.items.some((item) => item.sessionUpdate === "tool_call"));
    // One session runs one turn at a time.
    const busy = client.startTurn(one, "slow");
    assert.throws(() => client.startTurn(one, "slow"), (error: unknown) => error instanceof OrvletAcpError && error.code === -32600);
    await busy.result();
  } finally {
    await client.close();
  }
});

test("row 1763: steer joins the running turn, a second handle joins with earlier items, interrupt ends it", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({ cwd: dir });
    const handle = client.startTurn(sessionId, "slow");
    const turnId = await handle.started();
    const steered = await handle.steer("also mention blue");
    assert.deepEqual(steered, { turnId });
    assert.deepEqual((await lastRequest("_orvlet/session/steer")).params, { sessionId, text: "also mention blue", expectedTurnId: turnId });

    // A second handle sees the items produced so far, then the live ones, and the same result.
    const joined = client.joinTurn(sessionId);
    const early: string[] = [];
    for await (const update of joined.events()) early.push(...texts([update]));
    assert.deepEqual(early.slice(0, 2), [`start ${sessionId}`, "[steer] also mention blue"]);
    assert.ok(early.includes(`middle ${sessionId}`));
    assert.deepEqual(await joined.result(), await handle.result());
    assert.throws(() => client.joinTurn(sessionId), /No turn is running/u, "nothing to join after the turn ended");
    await assert.rejects(handle.steer("too late"), (error: unknown) => error instanceof OrvletAcpError && error.reason === "stale_turn");

    const hanging = client.startTurn(sessionId, "hang");
    await hanging.started();
    hanging.interrupt();
    const interrupted = await hanging.result();
    assert.equal(interrupted.stopReason, "cancelled");
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.partial, true);
    assert.deepEqual((await requests()).filter((request) => request.method === "session/cancel").at(-1)?.params, { sessionId });
  } finally {
    await client.close();
  }
});

test("row 1916: toolDisplayOf reads the display metadata and ignores anything malformed", () => {
  assert.deepEqual(
    toolDisplayOf({ _meta: { orvlet: { tool: { displayName: "Write file", icon: "edit", outcome: "denied", files: [{ path: "/a", role: "changed" }, { path: 3, role: "x" }] } } } }),
    { displayName: "Write file", icon: "edit", outcome: "denied", files: [{ path: "/a", role: "changed" }] },
  );
  assert.deepEqual(toolDisplayOf({ _meta: { orvlet: { tool: { displayName: "Run command", icon: "terminal", outcome: "weird" } } } }), { displayName: "Run command", icon: "terminal" });
  assert.equal(toolDisplayOf({ _meta: { orvlet: { tool: { displayName: "x", icon: "not-an-icon" } } } }), undefined);
  assert.equal(toolDisplayOf({}), undefined);
  assert.equal(toolDisplayOf({ _meta: "nope" }), undefined);
});

test("rows 1910 and 1902: introspection requests and isolation are sent in the right shape", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({
      cwd: dir,
      isolation: { settingSources: [], tools: ["Read"], skills: "none", mcp: "only-passed" },
      agents: [{ name: "helper", description: "d", prompt: "p", skills: "none", skipInstructions: true }],
    });
    const created = await lastRequest("session/new");
    assert.deepEqual(created.params._meta.orvlet.isolation, { settingSources: [], tools: ["Read"], skills: "none", mcp: "only-passed" });
    assert.equal(created.params._meta.orvlet.agents[0].skipInstructions, true);
    const usage = await client.contextUsage(sessionId, "full");
    assert.equal(usage.rows[0]?.id, "messages");
    assert.deepEqual((await lastRequest("_orvlet/session/context_usage")).params, { sessionId, mode: "full" });
    await client.contextUsage(sessionId);
    assert.deepEqual((await lastRequest("_orvlet/session/context_usage")).params, { sessionId, mode: "summary" });
    const capabilities = await client.capabilities(sessionId);
    assert.equal(capabilities.pluginLoadErrors[0]?.code, "bad");
    assert.equal((await client.effectiveSettings(dir)).cwd, dir);
    const effective = await client.effectiveConfiguration(sessionId);
    assert.deepEqual(effective.tools, ["Read"]);
    assert.equal(effective.mcpOnlyPassed, true);
    await assert.rejects(client.newSession({ cwd: dir, isolation: { settingSources: ["system" as never] } }), (error: unknown) => error instanceof OrvletAcpError && error.code === -32602);
    await assert.rejects(client.newSession({ cwd: dir, isolation: { mcp: "all" as never } }), (error: unknown) => error instanceof OrvletAcpError && error.code === -32602);
  } finally {
    await client.close();
  }
});
