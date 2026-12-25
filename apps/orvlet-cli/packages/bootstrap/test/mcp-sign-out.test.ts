// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-sign-out.test.ts
// `mcp/signOut` (specs/mcp-oauth-storage.md): the agent removes exactly the named server's sign-in
// records from its OS-backed store (here the Keychain-keyed file with the test stand-in folder),
// keeps other servers' records, and drops the live connection. The real Keychain is not used.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKeychainMcpOAuthCredentialStore } from "../../adapters/src/mcp/oauth-host-store.ts";
import { createCredentialKeyPrefix } from "../../adapters/src/mcp/oauth.ts";
import { MCP_OAUTH_RECORD_NAMES } from "../../adapters/src/mcp/oauth-sign-out.ts";
import { signOutMcpServerOp } from "../src/orvlet-protocol/mcp-sign-out.ts";

test("sign-out removes the server's records only and keeps the connection's lease", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-mcp-sign-out-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: join(home, "kc"), ORVLET_DATA_BASE_DIR: home };
  const store = createKeychainMcpOAuthCredentialStore({ env });
  const url = "https://mcp.example.test/mcp";
  const mine = createCredentialKeyPrefix("docs", url, { type: "authorization_code", scope: "read" });
  const other = createCredentialKeyPrefix("other", url, { type: "authorization_code" });
  await store.saveMany(Object.fromEntries(MCP_OAUTH_RECORD_NAMES.map((name) => [`${mine}:${name}`, `v-${name}`])));
  await store.save(`${other}:tokens`, "keep-me");
  const disconnected: string[] = [];
  const context = {
    deps: {
      env,
      mcpPort: {
        disconnectServer: async (name: string) => {
          disconnected.push(name);
          return undefined;
        },
      },
    },
  };
  const result = await signOutMcpServerOp(context as never, {
    workspace: { workspacePath: home, workspaceKey: home },
    serverName: "docs",
    transport: "http",
    url,
    oauth: { scope: "read" },
  });
  assert.deepEqual(result, { signedOut: true, removed: 6 });
  const again = await signOutMcpServerOp(context as never, {
    workspace: { workspacePath: home, workspaceKey: home },
    serverName: "docs",
    transport: "http",
    url,
    oauth: { scope: "read" },
  });
  assert.deepEqual(again, { signedOut: false, removed: 0 }, "nothing left to remove is reported as such");
  for (const name of MCP_OAUTH_RECORD_NAMES) assert.equal(await store.load(`${mine}:${name}`), null, name);
  assert.equal(await store.load(`${other}:tokens`), "keep-me");
  // The lease stays; the next ping finds no token and reconnects (a new sign-in).
  assert.deepEqual(disconnected, []);
});

test("the request is validated: only http/sse URL servers", async () => {
  await assert.rejects(
    signOutMcpServerOp({ deps: { env: {} } } as never, {
      workspace: { workspacePath: "/w", workspaceKey: "/w" },
      serverName: "docs",
      transport: "stdio",
      url: "https://x.test",
    }),
  );
});
