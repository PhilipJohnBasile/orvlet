import assert from "node:assert/strict";
import test from "node:test";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";

// specs/context-and-doctor.md: /context and /doctor open local panels; nothing is sent.
test("/context and /doctor are local commands without arguments", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/context"), { kind: "context", displayText: "/context" });
  assert.deepEqual(parseV4VisibleSlashCommand(" /Doctor "), { kind: "doctor", displayText: "/Doctor" });
  // This legacy parser does not admit these forms. The core local-command guard now
  // handles /context first, including unsupported arguments and retained attachments.
  assert.equal(parseV4VisibleSlashCommand("/context of this bug"), null);
  assert.equal(parseV4VisibleSlashCommand("/doctor", [{}]), null);
});
