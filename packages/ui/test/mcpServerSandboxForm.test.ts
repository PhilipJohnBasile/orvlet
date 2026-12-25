// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpServerSandboxForm.test.ts
// specs/mcp-sandbox.md: the MCP server form keeps a stdio server's sandbox through form, JSON and
// the session protocol; an invalid sandbox is dropped rather than half-applied.
import assert from "node:assert/strict";
import test from "node:test";
import { convertToOrvletAgentMcpServer, orvletProtocolMcpServerSchema } from "@orvlet/shared";
import {
  EMPTY_FORM,
  formToConfig,
  formToJsonDraft,
  jsonDraftToForm,
  serverToForm,
} from "../src/settings/mcpSettingsShared.js";

test("form, JSON and protocol keep a stdio server's sandbox", () => {
  const form = {
    ...EMPTY_FORM,
    name: "notes",
    command: "npx",
    args: "-y notes-mcp",
    sandboxMode: "read-only" as const,
    sandboxNetwork: false,
    sandboxFolders: "/Users/me/notes\n\n /Users/me/drafts ",
  };
  const config = formToConfig(form);
  assert.deepEqual(config.sandbox, {
    mode: "read-only",
    network: "off",
    writableFolders: ["/Users/me/notes", "/Users/me/drafts"],
  });
  const roundTrip = jsonDraftToForm(formToJsonDraft(form), EMPTY_FORM);
  assert.equal(roundTrip.sandboxMode, "read-only");
  assert.equal(roundTrip.sandboxFolders, "/Users/me/notes\n/Users/me/drafts");
  const edited = serverToForm({ name: "notes", config, scope: "user" } as never);
  assert.equal(edited.sandboxMode, "read-only");

  const protocol = convertToOrvletAgentMcpServer("notes", config);
  assert.ok(protocol && "command" in protocol);
  assert.deepEqual(protocol.sandbox, config.sandbox);
  assert.equal(orvletProtocolMcpServerSchema.safeParse(protocol).success, true);
});

test("no sandbox means unconfined; an invalid sandbox is never sent as unconfined", () => {
  assert.equal(formToConfig({ ...EMPTY_FORM, name: "x", command: "x" }).sandbox, undefined);
  const invalid = convertToOrvletAgentMcpServer("x", {
    command: "x",
    sandbox: { mode: "read-only", writableFolders: ["relative/path"] },
  });
  assert.equal(invalid, null, "the server is left out rather than started without its sandbox");
});
