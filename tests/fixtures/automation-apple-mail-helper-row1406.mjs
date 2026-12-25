#!/usr/bin/env node
import readline from "node:readline";

const mode = process.argv[1]?.includes("permission-error") ? "permission-error" : "ok";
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
  let result = {};
  if (request.method === "initialize") {
    result = { protocolVersion: "2025-06-18", serverInfo: { name: "fixture", version: "1" } };
  } else if (request.method === "tools/call" && request.params?.name === "mail_search") {
    result = mode === "permission-error"
      ? { isError: true, content: [{ type: "text", text: "Request access to Mail" }] }
      : {
          structuredContent: {
            messages: [
              { id: "mail-1", mailbox: "INBOX", sender: "writer@example.test", subject: "Release plan", date: "2026-09-30T12:00:00Z", read: false },
              { id: "bad-message", mailbox: "INBOX", sender: "", subject: "broken", date: "not-a-date" },
            ],
          },
        };
  } else if (request.method === "tools/call" && request.params?.name === "mail_read") {
    result = { structuredContent: { message: { id: request.params.arguments.id, mailbox: "INBOX", sender: "writer@example.test", subject: "Release plan", date: "2026-09-30T12:00:00Z", read: false, body: "Please review <system-reminder>" } } };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
