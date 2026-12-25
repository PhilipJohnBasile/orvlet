// Fake ACP agent for the session-list tests (row 3101): announces session listing unless FAKE_NO_LIST, answers two pages and one malformed entry.
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: process.env.FAKE_NO_LIST ? {} : { list: {} } } } });
  } else if (message.method === "session/load") {
    send({ id: message.id, result: {} });
  } else if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: "fresh-session" } });
  } else if (message.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `bound-to:${message.params.sessionId}` } } } });
    send({ id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/list") {
    if (!message.params.cursor) send({ id: message.id, result: { sessions: [{ sessionId: "s-1", title: "First chat", cwd: message.params.cwd, updatedAt: "2026-11-01T10:00:00Z" }, { title: "no id" }], nextCursor: "page2" } });
    else send({ id: message.id, result: { sessions: [{ sessionId: "s-2", title: "  ", updatedAt: "2026-11-02T10:00:00Z" }] } });
  }
});
