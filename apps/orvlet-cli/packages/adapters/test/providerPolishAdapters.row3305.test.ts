import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import type { ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import type { ExternalAgentProcessOptions } from "../src/external-agent/agent-process.ts";
import { piRpcDriver } from "../src/external-agent/pi-rpc-driver.ts";

type Update = Parameters<ExternalAgentTurnHandlers["onUpdate"]>[0];
type Request = { id: number; method: string };

const handlers = (onUpdate: (update: Update) => void): ExternalAgentTurnHandlers => ({
  onUpdate,
  onNotice() {},
  async requestPermission() { return "reject"; },
});

async function connect(t: test.TestContext, agentId: string, steering = false) {
  let transport!: ExternalAgentProcessOptions;
  const requests: Request[] = [];
  const send = (value: object) => transport.onStdout(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  const reply = (request: Request, result: unknown) => send({ id: request.id, result });
  const update = (sessionId: string, value: object) => send({ method: "session/update", params: { sessionId, update: value } });
  const connection = await AcpAgentConnection.start({
    agentId, title: agentId, command: "fixture", args: [], cwd: tmpdir(), env: {}, clientVersion: "test", installHint: "fixture",
    transport(options) {
      transport = options;
      return {
        pid: undefined, exit: undefined, hasExited: false,
        stderrTail: () => "", isCommandNotFound: () => false,
        waitForExit: async () => ({ code: 0, signal: null }),
        stop: async () => {},
        write(line) {
          const request = JSON.parse(line) as Request;
          requests.push(request);
          if (request.method === "initialize") {
            reply(request, {
              protocolVersion: 1,
              ...(steering ? { agentCapabilities: { _meta: { kiro: { extensionMethods: ["_session/steer"] } } } } : {}),
            });
          }
          if (request.method === "session/new") {
            update("unrelated", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign" }] });
            update("mine", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review the project" }] });
            reply(request, { sessionId: "mine" });
          }
        },
      };
    },
  });
  t.after(() => connection.close());
  return { connection, requests, reply, update };
}

test("OpenCode ACP publishes its reported commands in the first qualified setup snapshot", async (t) => {
  const { connection, requests } = await connect(t, "opencode");
  const snapshots: string[][] = [];
  connection.onOptionsChanged(() => snapshots.push(connection.sessionOptions.commands.map(({ name }) => name)));
  assert.equal(await connection.newSession(tmpdir()), "mine");
  assert.deepEqual(snapshots, [["review"]]);
  assert.equal(await connection.steer("mine", "No active prompt"), false);
  assert.equal(requests.some(({ method }) => method === "_session/steer"), false);
});

test("a late steering acknowledgement cannot be credited to another turn", async (t) => {
  const { connection, requests, reply } = await connect(t, "kiro", true);
  const sessionId = await connection.newSession(tmpdir());
  const input = { sessionId, prompt: [], signal: new AbortController().signal, handlers: handlers(() => {}) };
  const first = connection.prompt(input);
  const guide = connection.steer(sessionId, "Check the summary");
  assert.equal(requests.at(-1)?.method, "_session/steer");
  const steerRequest = requests.at(-1)!;
  reply(requests.findLast(({ method }) => method === "session/prompt")!, { stopReason: "end_turn" });
  await first;
  const second = connection.prompt(input);
  reply(steerRequest, { queued: true });
  assert.equal(await guide, false);
  reply(requests.at(-1)!, { stopReason: "end_turn" });
  await second;
});

test("Antigravity projects a successful update_steps call while retaining the completed tool row", async (t) => {
  const { connection, requests, update, reply } = await connect(t, "antigravity");
  const sessionId = await connection.newSession(tmpdir());
  const changes: Update[] = [];
  const run = connection.prompt({ sessionId, prompt: [], signal: new AbortController().signal, handlers: handlers((item) => changes.push(item)) });
  const steps = [
    { title: "Read the plan", status: "completed" },
    { content: "Check the result", status: "in_progress", priority: "high" },
  ];
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "steps", title: "Update Steps", status: "in_progress", rawInput: { steps } });
  update("unrelated", { sessionUpdate: "tool_call_update", toolCallId: "steps", status: "completed" });
  assert.deepEqual(changes.map(({ type }) => type), ["tool_call"]);
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "steps", status: "completed" });
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "malformed", title: "update_steps", status: "completed", rawInput: { steps: [{ status: "pending" }] } });
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "failed", title: "update_steps", status: "failed", rawInput: { steps } });
  reply(requests.at(-1)!, { stopReason: "end_turn" });
  await run;
  assert.deepEqual(changes.map(({ type }) => type), ["tool_call", "tool_call", "plan", "tool_call", "tool_call"]);
  assert.equal(changes[1]?.type === "tool_call" && changes[1].toolCall.status, "completed");
  assert.deepEqual(changes[2], {
    type: "plan", entries: [
      { content: "Read the plan", status: "completed", priority: "medium" },
      { content: "Check the result", status: "in_progress", priority: "high" },
    ],
  });
});

const piFixture = String.raw`
  const { createInterface } = require("node:readline");
  const send = (body) => process.stdout.write(JSON.stringify(body) + "\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, type, message } = JSON.parse(line);
    const ok = (data) => send({ id, type: "response", success: true, data });
    switch (type) {
      case "get_state": return ok({ sessionId: "pi-row3305" });
      case "get_available_models": return ok({ models: [] });
      case "get_commands": return ok({ commands: [] });
      case "prompt":
        if (message === "hold acknowledgement" || message === "acknowledge first") {
          if (message === "acknowledge first") ok({ disposition: "started" });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "preflight" } });
          return;
        }
        ok({ disposition: "started" });
        send({ type: "agent_end", messages: [] });
        setTimeout(() => {
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "child returned" } });
          send({ type: "agent_settled", aborted: false });
        }, 100);
        return;
      case "abort":
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "native cancellation" } });
        return send({ type: "agent_settled", aborted: true });
    }
  });
`;

async function pi(t: test.TestContext) {
  const session = await piRpcDriver({
    launch: { command: process.execPath, args: ["-e", piFixture, "--"], env: {}, installHint: "fixture" },
    cwd: tmpdir(), title: "Pi", agentId: "pi", clientVersion: "test",
    signal: new AbortController().signal, notice() {},
  });
  t.after(() => session.close());
  return session;
}

test("Pi waits for native settlement after an interim agent_end", { timeout: 5_000 }, async (t) => {
  const session = await pi(t);
  const changes: Update[] = [];
  const result = await session.prompt({
    prompt: [{ type: "text", text: "async child" }],
    signal: new AbortController().signal,
    handlers: handlers((update) => changes.push(update)),
  });
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(changes, [{ type: "text", text: "child returned" }]);
});

for (const message of ["hold acknowledgement", "acknowledge first"]) {
  test(`Pi waits for native cancellation when the fixture says "${message}"`, { timeout: 5_000 }, async (t) => {
    const session = await pi(t);
    const controller = new AbortController();
    const text: string[] = [];
    const result = await session.prompt({
      prompt: [{ type: "text", text: message }],
      signal: controller.signal,
      handlers: handlers((change) => {
        if (change.type !== "text") return;
        text.push(change.text);
        if (change.text === "preflight") controller.abort();
      }),
    });
    assert.deepEqual(result, { stopReason: "cancelled" });
    assert.deepEqual(text, ["preflight", "native cancellation"]);
  });
}
