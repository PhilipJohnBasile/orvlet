// Run with: pnpm exec tsx --test tests/mcp-oauth-host-store.test.ts
// MCP OAuth under the desktop Host (specs/mcp-oauth-storage.md): the agent's MCP adapter keeps its
// sign-in through the Host's store — every read and change crosses the validated
// `interaction/mcpOAuthCredentials` request — against an OAuth-protected MCP server on 127.0.0.1:
// discovery, dynamic client registration, PKCE authorization, code exchange, later connections
// without a browser, refresh and retry after a 401, a new sign-in after the grant is revoked, and
// sign-out. The OS cipher is a stand-in for Main's safeStorage; the real Keychain is not used.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  orvletMcpOAuthCredentialsRequestParamsSchema,
  orvletMcpOAuthCredentialsResponseSchema,
} from "../packages/shared/src/mcp-oauth-credentials.ts";
import { createMcpOAuthCredentialHost } from "../packages/services/src/credential/mcpOAuthCredentialHost.ts";
import { createCredentialCipherProvider } from "../packages/services/src/credential/providers/credentialCipherProvider.ts";
import {
  createHostMcpOAuthCredentialStore,
  createMcpAdapter,
  signOutMcpServer,
} from "../apps/orvlet-cli/packages/adapters/src/mcp/index.ts";
import { startOAuthMcpFixture } from "../apps/orvlet-cli/packages/cli/test/oauth-mcp-fixture.ts";

const osEncryption = {
  encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
  decrypt: async (value: string) => Buffer.from(value, "base64").toString("utf8").replace(/^os:/u, ""),
};

async function approveInBrowser(authorizationUrl: string): Promise<void> {
  const approval = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(approval.status, 302);
  const landed = await fetch(approval.headers.get("location")!);
  assert.ok(landed.ok, `callback answered ${landed.status}`);
}

test("sign in, reconnect, refresh, sign in again after revocation, and sign out through the Host store", async () => {
  const oauth = await startOAuthMcpFixture();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-oauth-host-"));
  const hostFile = join(dir, ".orvlet", "v2", "credentials.json");
  const host = createMcpOAuthCredentialHost({
    filePath: hostFile,
    cipherProvider: createCredentialCipherProvider({ encryption: osEncryption }),
  });
  const wire: string[] = [];
  let requestId = 0;
  const credentialStore = createHostMcpOAuthCredentialStore({
    env: { ORVLET_DATA_BASE_DIR: dir },
    // The protocol boundary: both directions are validated like the real request.
    request: async (request) => {
      const params = orvletMcpOAuthCredentialsRequestParamsSchema.parse({ ...request, requestId: `r${++requestId}` });
      wire.push(params.op);
      return orvletMcpOAuthCredentialsResponseSchema.parse(await host(params));
    },
  });
  const authorizationUrls: string[] = [];
  const adapter = () =>
    createMcpAdapter({
      clientName: "orvlet",
      clientVersion: "test",
      workingDirectory: dir,
      env: { ORVLET_DATA_BASE_DIR: dir },
      mcpOAuth: {
        credentialStore,
        authorizationTimeoutMs: 20_000,
        openAuthorizationUrl: (context) => {
          authorizationUrls.push(context.authorizationUrl);
          void approveInBrowser(context.authorizationUrl);
        },
      },
    });
  const config = { type: "http", url: oauth.mcpUrl } as never;
  try {
    const first = adapter();
    try {
      const firstStatus = await first.connectServer("demo", config);
      assert.equal(firstStatus.status, "connected", JSON.stringify(firstStatus));
    } finally {
      await first.close();
    }
    assert.equal(authorizationUrls.length, 1);
    assert.deepEqual(oauth.grants, ["authorization_code"]);
    assert.ok(wire.includes("mutate") && wire.includes("loadMany"), "the adapter used the Host store");
    const onDisk = await readFile(hostFile, "utf8");
    assert.doesNotMatch(onDisk, /at-1-|rt-1-|client-1"/u, "no token or client in plaintext");
    const records = JSON.parse(onDisk) as Record<string, string>;
    assert.ok(Object.keys(records).length > 0);
    for (const [key, value] of Object.entries(records)) {
      assert.match(key, /^mcp:oauth:/u);
      assert.match(value, /^enc:os:v1:/u);
    }

    // Reconnect in a new process-like adapter: the stored sign-in is used, no browser.
    const second = adapter();
    try {
      assert.equal((await second.connectServer("demo", config)).status, "connected");
      assert.match(
        JSON.stringify(await second.callTool({ serverName: "demo", toolName: "whoami", arguments: {} })),
        /signed in with at-1/u,
      );
      // A 401 refreshes and retries.
      oauth.revoke(oauth.acceptedTokens.at(-1)!);
      assert.match(
        JSON.stringify(await second.callTool({ serverName: "demo", toolName: "whoami", arguments: {} })),
        /signed in with at-2/u,
      );
      assert.deepEqual(oauth.grants, ["authorization_code", "refresh_token"]);
    } finally {
      await second.close();
    }
    assert.equal(authorizationUrls.length, 1, "no browser for reconnect or refresh");

    // The grant is withdrawn: the refresh fails and the next connection signs in again.
    oauth.revokeGrants();
    const third = adapter();
    try {
      assert.equal((await third.connectServer("demo", config)).status, "connected");
    } finally {
      await third.close();
    }
    assert.equal(authorizationUrls.length, 2, "a new sign-in after revocation");
    assert.equal(oauth.grants.filter((grant) => grant === "authorization_code").length, 2);

    // Sign out: every record of the server is removed; the next connection asks again.
    const signedOut = await signOutMcpServer({ name: "demo", config, credentialStore });
    assert.equal(signedOut.applicable, true);
    assert.ok(signedOut.removed >= 5, `removed ${signedOut.removed} records`);
    assert.deepEqual(JSON.parse(await readFile(hostFile, "utf8")), {});
    const fourth = adapter();
    try {
      assert.equal((await fourth.connectServer("demo", config)).status, "connected");
    } finally {
      await fourth.close();
    }
    assert.equal(authorizationUrls.length, 3, "signing out requires a new sign-in");
  } finally {
    await oauth.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Host without OS encryption stops the sign-in before a client is registered", async () => {
  const oauth = await startOAuthMcpFixture();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-oauth-host-none-"));
  const host = createMcpOAuthCredentialHost({
    filePath: join(dir, "credentials.json"),
    cipherProvider: createCredentialCipherProvider({}),
  });
  const credentialStore = createHostMcpOAuthCredentialStore({
    env: { ORVLET_DATA_BASE_DIR: dir },
    request: async (request) => host(orvletMcpOAuthCredentialsRequestParamsSchema.parse({ ...request, requestId: "r" })),
  });
  const shown: string[] = [];
  const adapter = createMcpAdapter({
    clientVersion: "test",
    env: { ORVLET_DATA_BASE_DIR: dir },
    mcpOAuth: { credentialStore, authorizationTimeoutMs: 5_000, openAuthorizationUrl: (context) => void shown.push(context.authorizationUrl) },
  });
  try {
    const status = await adapter.connectServer("demo", { type: "http", url: oauth.mcpUrl } as never);
    assert.notEqual(status.status, "connected");
    assert.deepEqual(oauth.registeredClients, []);
    assert.deepEqual(shown, []);
  } finally {
    await adapter.close();
    await oauth.close();
    await rm(dir, { recursive: true, force: true });
  }
});
