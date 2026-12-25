// Scripted native defaults and setter failures over the real RPC transport; no model or credential use.
import readline from "node:readline";
let sessionId = "parent";
let thinkingLevel = "medium";
let reset = false;
const model = { provider: "fixture", id: "reasoning", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium" } };
for await (const line of readline.createInterface({ input: process.stdin })) {
  const body = JSON.parse(line);
  let data = {};
  let success = true;
  switch (body.type) {
    case "get_state": data = { sessionId, sessionFile: `/${sessionId}.jsonl`, thinkingLevel, model }; break;
    case "get_available_models": data = { models: [model] }; break;
    case "get_commands": data = { commands: [] }; break;
    case "new_session": sessionId = "reset"; thinkingLevel = "medium"; reset = true; data = { cancelled: false }; break;
    case "set_model": break;
    case "set_thinking_level":
      if (reset && process.env.PI_RESET_FAULT === "error") success = false;
      else if (!(reset && process.env.PI_RESET_FAULT === "ignore")) thinkingLevel = body.level;
      break;
    default: success = false;
  }
  process.stdout.write(`${JSON.stringify({ type: "response", id: body.id, success, data })}\n`);
}
