// A negotiated Kiro V3 protocol fixture, never real-account evidence.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const state = { mode: "vibe", model: "reasoning", effortLevel: "low", autopilot: "on" };
const option = (id, values, category) => ({ id, name: id, category, type: "select", currentValue: state[id], options: values.map(value => ({ value, name: value })) });
const options = () => [option("mode", ["vibe", "reviewer"], "mode"), option("model", ["reasoning", "plain"], "model"), ...(state.model === "reasoning" ? [option("effortLevel", ["low", "high"], "thought_level")] : []), option("autopilot", ["on", "off"])];
let promptId;
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  appendFileSync(process.env.KIRO_TEST_LOG, `${line}\n`);
  const result = value => send({ id: m.id, result: value });
  if (m.method === "initialize") return result({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: false }, ...(process.env.KIRO_TEST_EXTENSIONS === "absent" ? {} : { _meta: { kiro: process.env.KIRO_TEST_EXTENSIONS === "empty" ? {} : { extensionMethods: process.env.KIRO_TEST_EXTENSIONS === "true" ? ["_session/steer", "_kiro/session/compact"] : [] } } }) } });
  if (m.method === "session/new") return result({ sessionId: "kiro-test-session", configOptions: options() });
  if (m.method === "session/set_config_option") { state[m.params.configId] = m.params.value; return result({ configOptions: options() }); }
  if (m.method === "_kiro/session/compact") return result({});
  if (m.method === "session/prompt") { promptId = m.id; if (m.params.prompt?.[0]?.text === "finish") return result({ stopReason: "end_turn" }); send({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } } }); return; }
  if (m.method === "_session/steer") { result({ queued: true }); send({ id: promptId, result: { stopReason: "end_turn" } }); return; }
  if (m.method === "session/cancel") { send({ id: promptId, result: { stopReason: "cancelled" } }); return; }
  send({ id: m.id, error: { code: -32601, message: "Unsupported method" } });
});
