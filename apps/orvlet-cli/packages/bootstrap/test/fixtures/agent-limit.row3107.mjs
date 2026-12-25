// Synthetic Claude Code stream-json peer for row 3107: a turn ends on a subscription limit, worded the two ways Claude Code
// words it (free text, or a Unix reset time after a bar). Any other prompt succeeds, so a limit is not the peer's only answer.
import { createInterface } from "node:readline";
const sessionId = "limit-session";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request" && message.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [] } } });
    return;
  }
  if (message.type !== "user") return;
  const content = message.message?.content;
  const text = Array.isArray(content) ? content.map((block) => block.text ?? "").join(" ") : String(content);
  const limit = /LIMIT-TEXT/u.test(text) ? "5-hour limit reached ∙ resets 5pm (America/New_York)" : /LIMIT-EPOCH/u.test(text) ? "Claude AI usage limit reached|1767225600" : null;
  if (limit) {
    send({ type: "result", subtype: "error_during_execution", is_error: true, result: limit, session_id: sessionId });
    return;
  }
  send({ type: "assistant", message: { id: "m-ok", role: "assistant", content: [{ type: "text", text: "peer-ok" }] } });
  send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sessionId });
});
