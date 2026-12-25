#!/usr/bin/env node
// Fixture ACP agent for the prewarm tests (ledger row 1871). Speaks newline-delimited JSON-RPC on
// stdio like `orvlet acp`: `initialize` takes ORVLET_FAKE_INIT_MS (a slow start), `session/new`
// records the folder and the _meta it was given and answers at once, `session/prompt` answers with
// the folder, or first asks for a permission when the text says "ask". Started as `node <this> acp`.
import { createInterface } from "node:readline";

const INIT_MS = Number(process.env.ORVLET_FAKE_INIT_MS ?? 0);
const sessions = new Map();
let nextSession = 1;
let pendingPermission;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id !== undefined && method === undefined) {
    if (pendingPermission && pendingPermission.id === id) {
      const { sessionId, promptId } = pendingPermission;
      pendingPermission = undefined;
      const outcome = message.result?.outcome?.outcome === "selected" && message.result.outcome.optionId === "allow_once" ? "allowed" : "denied";
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `permission ${outcome}` } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
    return;
  }
  switch (method) {
    case "initialize":
      setTimeout(
        () => send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake-orvlet", pid: process.pid } } }),
        INIT_MS,
      );
      return;
    case "session/new": {
      const sessionId = `fake-${nextSession++}`;
      sessions.set(sessionId, { cwd: params.cwd, meta: params._meta ?? null });
      return send({ jsonrpc: "2.0", id, result: { sessionId, modes: { currentModeId: "build" } } });
    }
    case "session/prompt": {
      const sessionId = params.sessionId;
      const text = params.prompt?.map((part) => part.text ?? "").join("") ?? "";
      const session = sessions.get(sessionId);
      if (text.includes("ask")) {
        pendingPermission = { id: 900, sessionId, promptId: id };
        return send({
          jsonrpc: "2.0",
          id: 900,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "call_1", title: "Write file", kind: "edit", rawInput: { file_path: "x.txt" } },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `cwd=${session?.cwd} meta=${JSON.stringify(session?.meta)}` } } },
      });
      return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
