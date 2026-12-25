import assert from "node:assert/strict";
import test from "node:test";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import {
  describeRequestPurpose,
  summarizeLastModelRequest,
} from "../src/session-diagnostics/LastModelRequestDialog.js";

// specs/request-inspector.md: the dialog's summary and the composer's /request.
test("summary lines name the purpose, provider, model and endpoint", () => {
  const lines = summarizeLastModelRequest({
    capturedAt: "2026-09-25T10:00:00.000Z",
    purpose: "agent_step",
    providerId: "ollama",
    modelId: "qwen3",
    method: "POST",
    url: "http://127.0.0.1:11434/v1/chat/completions",
    headers: {},
    body: {},
    bodyTruncated: true,
  });
  assert.equal(lines[0], "Agent step · ollama · qwen3");
  assert.equal(lines[1], "POST http://127.0.0.1:11434/v1/chat/completions");
  assert.match(lines[2]!, /body shortened$/u);
  assert.equal(describeRequestPurpose("session_title"), "Session title");
});

test("/request is a local command without arguments", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/request"), { kind: "request", displayText: "/request" });
  assert.equal(parseV4VisibleSlashCommand("/request more"), null);
  assert.equal(parseV4VisibleSlashCommand("/request", [{}]), null);
});
