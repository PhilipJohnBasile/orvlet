// Run with: pnpm exec tsx --test tests/mcp-oauth-client-metadata-url.row1972.test.ts
// specs/mcp-oauth-issuer-binding.md: oauth.clientMetadataUrl survives the Settings -> protocol -> sign-out path.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletProtocolMcpServerSchema, orvletMcpSignOutParamsSchema } from "../packages/shared/src/orvlet-protocol/index.ts";

const oauth = { type: "authorization_code", clientMetadataUrl: "https://example.test/clients/orvlet.json", scope: "mcp" };

test("a server saved from Settings keeps oauth.clientMetadataUrl", () => {
  const parsed = orvletProtocolMcpServerSchema.parse({ name: "s", type: "http", url: "http://127.0.0.1:9/mcp", headers: [], oauth });
  assert.equal((parsed as { oauth?: { clientMetadataUrl?: string } }).oauth?.clientMetadataUrl, oauth.clientMetadataUrl);
});

test("sign-out carries clientMetadataUrl so the CIMD-keyed credential is found", () => {
  const parsed = orvletMcpSignOutParamsSchema.parse({
    workspace: { workspacePath: "/tmp/w", workspaceKey: "w" },
    serverName: "s",
    transport: "http",
    url: "http://127.0.0.1:9/mcp",
    oauth: { clientMetadataUrl: oauth.clientMetadataUrl },
  });
  assert.equal(parsed.oauth?.clientMetadataUrl, oauth.clientMetadataUrl);
});
