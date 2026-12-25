// Test-only MCP peer. The driver releases each handshake independently by creating its gate file.
import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const gate = process.argv[2];
const record = (event) => appendFile(gate + ".log", event + "\n");
const messages = createInterface({ input: process.stdin });
for await (const line of messages) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case "initialize": {
      await record("pending");
      const deadline = Date.now() + 25_000;
      while (!(await readFile(gate, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      }))) {
        if (Date.now() > deadline) throw new Error("The test did not release the MCP handshake.");
        await delay(20);
      }
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "gated", version: "1" } };
      break;
    }
    case "tools/list":
      // Exceed the 16-tool threshold for the test's 32K context even if the built-in set changes.
      result = { tools: [{
        name: "lookup",
        description: "Return the fixture value.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      }, ...Array.from({ length: 16 }, (_, index) => ({
        name: "other_" + index, description: "Unused fixture tool.",
        inputSchema: { type: "object", properties: {} },
      }))] };
      break;
    case "tools/call":
      if (params.name !== "lookup") throw new Error("Unexpected tool");
      result = { content: [{ type: "text", text: "Gated server result" }] };
      break;
    case "ping":
      result = {};
      break;
    default:
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported method" } }) + "\n");
      continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  await record(method);
}
