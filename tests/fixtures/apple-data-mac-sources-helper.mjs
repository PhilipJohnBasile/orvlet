#!/usr/bin/env node
// Fake `orvlet-apple-data` for the row 1483 tests (specs/knowledge-mac-sources.md). It speaks the
// real helper's command line and line-delimited MCP protocol for the read-only Notes, Mail and
// Calendar tools, serving synthetic items from `<this file>.fixture.json`, and appends every call to
// `<this file>.calls.jsonl`. It reads no real app data and never prompts. A connector listed in the
// fixture's `deny` answers with the real helper's manual-step tool error.
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";

const self = process.argv[1];
const fixture = JSON.parse(readFileSync(`${self}.fixture.json`, "utf8"));
const log = (entry) => appendFileSync(`${self}.calls.jsonl`, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const [command, flag, ids] = process.argv.slice(2);

if (command === "status") {
  log({ command: "status" });
  const granted = (id) => ((fixture.deny ?? []).includes(id) ? "denied" : "granted");
  process.stdout.write(
    `${JSON.stringify({ calendar: granted("calendar"), reminders: "notDetermined", contacts: "notDetermined", notes: granted("notes"), mail: granted("mail"), messages: "denied", maps: "granted", music: "unknown", shortcuts: "granted", messages_send: "unknown" })}\n`,
  );
  process.exit(0);
}
if (command !== "mcp" || flag !== "--connectors") {
  log({ command: command ?? "", refused: true });
  process.stderr.write("unsupported command\n");
  process.exit(2);
}
const connectors = new Set(String(ids ?? "").split(",").filter(Boolean));
log({ command: "mcp", connectors: [...connectors] });
const TOOL_CONNECTOR = { notes_search: "notes", notes_read: "notes", mail_search: "mail", mail_read: "mail", calendar_list_events: "calendar" };
const LABEL = { notes: "Notes", mail: "Mail", calendar: "Calendar" };

function call(name, args) {
  const connector = TOOL_CONNECTOR[name];
  if (!connector || !connectors.has(connector)) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  if ((fixture.deny ?? []).includes(connector)) {
    return { isError: true, content: [{ type: "text", text: `${LABEL[connector]} access has not been granted to Orvlet. Open Settings → Connectors in Orvlet and choose Request access next to ${LABEL[connector]}.` }] };
  }
  switch (name) {
    case "notes_search":
      return { structuredContent: { notes: (fixture.notes ?? []).slice(0, args.limit ?? 50).map(({ text, ...note }) => ({ ...note, snippet: text.slice(0, 120) })) } };
    case "notes_read": {
      const note = (fixture.notes ?? []).find((candidate) => candidate.id === args.id);
      return note ? { structuredContent: { note } } : { isError: true, content: [{ type: "text", text: "No note has this id." }] };
    }
    case "mail_search":
      return { structuredContent: { messages: (fixture.mail ?? []).slice(0, args.limit ?? 50).map(({ body: _body, ...message }) => message) } };
    case "mail_read": {
      const message = (fixture.mail ?? []).find((candidate) => candidate.id === args.id);
      return message ? { structuredContent: { message } } : { isError: true, content: [{ type: "text", text: "No message has this id." }] };
    }
    case "calendar_list_events":
      return { structuredContent: { start: args.start, end: args.end, events: (fixture.events ?? []).slice(0, args.limit ?? 50) } };
    default:
      return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    process.exitCode = 1;
    return;
  }
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "orvlet-apple-data-fixture", version: "1" } };
  else if (request.method === "tools/call") {
    log({ tool: request.params?.name, arguments: request.params?.arguments ?? {} });
    result = call(request.params?.name, request.params?.arguments ?? {});
  } else result = {};
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
