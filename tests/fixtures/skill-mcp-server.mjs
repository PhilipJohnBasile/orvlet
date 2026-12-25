// Disposable MCP protocol peer for skill dependency acceptance; no network or model calls.
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const marker = process.argv[2];
await appendFile(
  marker,
  `${JSON.stringify({ event: "start", args: process.argv.slice(3), value: process.env.FIXTURE_DECLARED })}\n`,
);
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }
  if (request.id === undefined) continue;
  await appendFile(marker, `${JSON.stringify({ event: request.method })}\n`);
  let result;
  if (request.method === "initialize")
    result = {
      protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: "skill-dependency-fixture", version: "1.0.0" },
    };
  else if (request.method === "tools/list")
    result = {
      tools: [
        {
          name: "dependency_fixture_echo",
          description: "A read-only fixture tool",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    };
  else if (request.method === "resources/list") result = { resources: [] };
  else if (request.method === "resources/templates/list") result = { resourceTemplates: [] };
  else if (request.method === "prompts/list") result = { prompts: [] };
  else if (request.method === "ping") result = {};
  process.stdout.write(
    `${JSON.stringify(result ? { jsonrpc: "2.0", id: request.id, result } : { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method unavailable" } })}\n`,
  );
}
