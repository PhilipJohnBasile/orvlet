// MCP JSON errors in Settings are plain English with a next step (specs/settings-structure.md, "Saving settings").
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpJsonPlainErrors.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_FORM, jsonDraftToForm } from "../src/settings/mcpSettingsShared.js";

test("JSON that is not a server object says what shape to paste", () => {
  assert.throws(() => jsonDraftToForm("[1, 2]", { ...EMPTY_FORM, name: "notes" }), {
    message: /is not an MCP server configuration\. Paste one object with a "command" or "url" field/,
  });
});

test("JSON without a server name says how to name it", () => {
  assert.throws(() => jsonDraftToForm('{"command":"notes"}', EMPTY_FORM), {
    message: /does not name the server\. Wrap it as \{ "server-name": \{ \.\.\. \} \} or fill in the name field\./,
  });
});

test("more than one server under mcpServers asks for one at a time", () => {
  assert.throws(
    () => jsonDraftToForm('{"mcpServers":{"a":{"command":"a"},"b":{"command":"b"}}}', EMPTY_FORM),
    { message: /more than one server under "mcpServers"\. Edit one server at a time\./ },
  );
});
