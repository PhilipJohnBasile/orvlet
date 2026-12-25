// A local stdio MCP double of a Linear MCP server (row 1675). It speaks newline-delimited JSON-RPC
// (initialize, tools/list, tools/call) and offers list_issues, get_issue and save_comment with
// Linear-like JSON text results. Issues are read from LINEAR_MCP_ISSUES on every call so a test can
// change one between calls; every tool call is appended to LINEAR_MCP_CALLS. No network is used.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const issuesFile = process.env.LINEAR_MCP_ISSUES;
const callsFile = process.env.LINEAR_MCP_CALLS;
const tools = [
  { name: "list_issues", description: "List issues", inputSchema: { type: "object", properties: { limit: { type: "number" }, label: { type: "string" }, team: { type: "string" }, cursor: { type: "string" } } } },
  { name: "get_issue", description: "Get an issue", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "save_comment", description: "Create a comment", inputSchema: { type: "object", properties: { issueId: { type: "string" }, body: { type: "string" } }, required: ["issueId", "body"] } },
];
let comments = 0;

function issues() {
  return JSON.parse(readFileSync(issuesFile, "utf8"));
}
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function text(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}
function call(name, args) {
  appendFileSync(callsFile, `${JSON.stringify({ name, args })}\n`);
  if (name === "list_issues") {
    const list = issues()
      .filter((issue) => !args.label || issue.labels.includes(args.label))
      .filter((issue) => !args.team || issue.identifier.startsWith(`${args.team}-`))
      .map(({ description: _description, ...summary }) => summary);
    return text({ issues: list.slice(0, args.limit ?? 50), hasNextPage: false });
  }
  if (name === "get_issue") {
    const issue = issues().find((item) => item.identifier === args.id || item.id === args.id);
    if (!issue) return { ...text("Issue not found"), isError: true };
    return text(issue);
  }
  if (name === "save_comment") {
    comments += 1;
    return text({ id: `mcp-comment-${comments}`, url: `https://linear.app/acme/issue/x#comment-${comments}`, body: args.body });
  }
  return { ...text(`Unknown tool ${name}`), isError: true };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return; // notifications
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "linear-double", version: "1.0.0" } } });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools } });
  } else if (message.method === "tools/call") {
    send({ jsonrpc: "2.0", id: message.id, result: call(message.params.name, message.params.arguments ?? {}) });
  } else if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
