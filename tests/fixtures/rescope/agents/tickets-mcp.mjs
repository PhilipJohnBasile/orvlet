// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A per-user ticket MCP server for the shared-agent acceptance (specs/shared-agent-bundles.md):
// it answers only for the person whose TICKETS_TOKEN it was started with and logs the SHA-256 of
// that token (never the token) to <log dir>/calls.jsonl. Usage: node tickets-mcp.mjs <db.json> <log dir>
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [dbPath, logDir] = process.argv.slice(2);
const db = JSON.parse(readFileSync(dbPath, "utf8"));
const token = process.env.TICKETS_TOKEN ?? "";
const tokenSha256 = createHash("sha256").update(token).digest("hex");
const account = db[tokenSha256];
mkdirSync(logDir, { recursive: true });
const log = (event) => appendFileSync(join(logDir, "calls.jsonl"), `${JSON.stringify({ ...event, tokenSha256, at: new Date().toISOString() })}\n`);
log({ event: "start" });

const tool = {
  name: "list_open_tickets",
  description: "List the open support tickets assigned to the signed-in user.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
};

for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }
  if (request.id === undefined) continue;
  let result;
  if (request.method === "initialize") {
    result = { protocolVersion: request.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tickets-fixture", version: "1.0.0" } };
  } else if (request.method === "tools/list") result = { tools: [tool] };
  else if (request.method === "tools/call" && request.params?.name === tool.name) {
    log({ event: "call", owner: account?.owner ?? null });
    result = account
      ? { content: [{ type: "text", text: JSON.stringify({ owner: account.owner, tickets: account.tickets }) }] }
      : { isError: true, content: [{ type: "text", text: "The ticket token is not valid." }] };
  } else if (request.method === "ping") result = {};
  else if (request.method === "resources/list") result = { resources: [] };
  else if (request.method === "prompts/list") result = { prompts: [] };
  process.stdout.write(`${JSON.stringify(result ? { jsonrpc: "2.0", id: request.id, result } : { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method unavailable" } })}\n`);
}
