// Synthetic ACP peer for row 3095: reports models, modes and a config option, accepts changes, announces
// a change of its own (the prompt text LIVE), and supports session/load. Logs the wire to a file.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [logPath] = process.argv.slice(2);
const sessionId = "options-session";
const state = { model: "alpha", mode: "build", effort: "medium" };
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const configOptions = () => [{ id: "effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: state.effort, options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] }];
const sessionResult = () => ({
  sessionId,
  models: { currentModelId: state.model, availableModels: [{ modelId: "alpha", name: "Alpha" }, { modelId: "beta", name: "Beta" }] },
  modes: { currentModeId: state.mode, availableModes: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] },
  configOptions: configOptions(),
});
const say = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  void appendFile(logPath, `${JSON.stringify({ pid: process.pid, ...message })}\n`).then(() => {
    const { id, method, params } = message;
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (method === "session/new") send({ id, result: sessionResult() });
    else if (method === "session/load") send({ id, result: sessionResult() });
    else if (method === "session/set_model") { state.model = params.modelId; send({ id, result: {} }); }
    else if (method === "session/set_mode") { state.mode = params.modeId; send({ id, result: {} }); }
    else if (method === "session/set_config_option") { state[params.configId] = params.value; send({ id, result: { configOptions: configOptions() } }); }
    else if (method === "session/prompt") {
      const text = (params.prompt ?? []).map((block) => block.text ?? "").join(" ");
      say(`state:model=${state.model};mode=${state.mode};effort=${state.effort}`);
      send({ id, result: { stopReason: "end_turn" } });
      if (/LIVE/u.test(text)) setTimeout(() => { state.effort = "high"; send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: configOptions() } } }); }, 1500);
    }
  }).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
});
