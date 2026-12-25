// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-oauth-e2e.test.ts
// MCP OAuth for a remote server, against an OAuth-protected MCP server on 127.0.0.1: the MCP adapter
// (the same createMcpAdapter `orvlet mcp login` and the agent use) runs discovery, dynamic client
// registration, a PKCE authorization through its loopback callback and the code exchange; later
// connections use the stored tokens, refresh a near-expiry token before use, and refresh and retry
// after a 401. The test plays the user's browser by following the authorization URL.
//
// The first test injects a store whose cipher stands in for the OS one. The last test runs the
// shipped `orvlet mcp login` / `logout`, whose default store keeps a key in the macOS Keychain
// (specs/mcp-oauth-storage.md); under ORVLET_ENV=test a folder stands in for the Keychain, so the
// real Keychain is never touched.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { McpServerConfig } from "@orvlet/contracts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { createSharedOrvletCredentialStore } from "../../adapters/src/auth/shared-credentials.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { CLI_BUNDLE, createIsolatedHome, runCli } from "./headless-harness.ts";
import { startOAuthMcpFixture } from "./oauth-mcp-fixture.ts";

/** Stands in for the OS keychain cipher (reversible, never plaintext on disk). */
const osCipherStandIn = {
  encrypt: (value: string) => `os-test:${Buffer.from(value, "utf8").toString("base64")}`,
  decrypt: (value: string) => Buffer.from(value.replace(/^os-test:/u, ""), "base64").toString("utf8"),
};

/** The user's browser: the server approves and redirects to the adapter's loopback callback. */
async function approveInBrowser(authorizationUrl: string): Promise<void> {
  const approval = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(approval.status, 302);
  const callback = approval.headers.get("location")!;
  assert.match(callback, /^http:\/\/(127\.0\.0\.1|localhost):\d+\//u, "the redirect goes to a loopback callback");
  const landed = await fetch(callback);
  assert.ok(landed.ok, `callback answered ${landed.status}`);
}

test("sign in with PKCE, then use, refresh before expiry, and refresh and retry after a 401", async () => {
  const oauth = await startOAuthMcpFixture();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-oauth-"));
  const credentialStore = createSharedOrvletCredentialStore({ filePath: join(dir, "credentials.json"), cipher: osCipherStandIn });
  const authorizationUrls: string[] = [];
  const adapter = () =>
    createMcpAdapter({
      clientName: "orvlet",
      clientVersion: "test",
      workingDirectory: dir,
      env: {},
      mcpOAuth: {
        credentialStore,
        authorizationTimeoutMs: 20_000,
        openAuthorizationUrl: (context) => {
          authorizationUrls.push(context.authorizationUrl);
          void approveInBrowser(context.authorizationUrl);
        },
      },
    });
  const config = { type: "http", url: oauth.mcpUrl } as unknown as McpServerConfig;
  try {
    // Sign in. The first access token lives 32 seconds: fresh now, inside the adapter's 30-second
    // refresh margin a few seconds later, so the next connection refreshes it.
    oauth.accessTokenLifetimeSeconds = 32;
    const first = adapter();
    try {
      const status = await first.connectServer("demo", config);
      assert.equal(status.status, "connected", JSON.stringify(status));
    } finally {
      await first.close();
    }
    oauth.accessTokenLifetimeSeconds = 3600;
    assert.equal(authorizationUrls.length, 1);
    const authorize = new URL(authorizationUrls[0]!);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("response_type"), "code");
    assert.equal(authorize.searchParams.get("client_id"), "client-1", "dynamic client registration");
    assert.deepEqual(oauth.grants, ["authorization_code"]);
    assert.ok(oauth.acceptedTokens.some((token) => token.startsWith("at-1-")));
    // Stored through the store's cipher: no token in plaintext on disk.
    const onDisk = await readFile(credentialStore.filePath, "utf8");
    assert.doesNotMatch(onDisk, /at-1-|rt-1-/u);
    assert.match(onDisk, /os-test:/u);

    // A later connection: the stored token is near expiry, so it is refreshed first; no browser.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const second = adapter();
    try {
      assert.equal((await second.connectServer("demo", config)).status, "connected");
      const result = await second.callTool({ serverName: "demo", toolName: "whoami", arguments: {} });
      assert.match(JSON.stringify(result), /signed in with at-2/u);
      assert.deepEqual(oauth.grants, ["authorization_code", "refresh_token"]);

      // The server stops accepting the token: the call gets 401, the adapter refreshes and retries.
      oauth.revoke(oauth.acceptedTokens.at(-1)!);
      const retried = await second.callTool({ serverName: "demo", toolName: "whoami", arguments: {} });
      assert.match(JSON.stringify(retried), /signed in with at-3/u);
      assert.deepEqual(oauth.grants, ["authorization_code", "refresh_token", "refresh_token"]);
    } finally {
      await second.close();
    }
    assert.equal(authorizationUrls.length, 1, "refreshes never reopened the browser");
  } finally {
    await oauth.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** Runs `orvlet mcp login` and plays the browser as soon as the URL is printed. */
async function loginWithBrowser(env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string; urls: string[] }> {
  const child = spawn(process.execPath, [CLI_BUNDLE, "mcp", "login", "demo", "--no-browser"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const urls: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    for (const match of stderr.matchAll(/^(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/gmu)) {
      if (!urls.includes(match[1]!)) {
        urls.push(match[1]!);
        void approveInBrowser(match[1]!);
      }
    }
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
  const [code] = (await once(child, "exit")) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr, urls };
}

test("the shipped `orvlet mcp login` signs in with the Keychain-keyed store, and logout signs out", async () => {
  const oauth = await startOAuthMcpFixture();
  const home = await createIsolatedHome();
  try {
    assert.equal((await runCli(["mcp", "add", "demo", "--url", oauth.mcpUrl], { env: home.env, cwd: home.workspace })).code, 0);
    const login = await loginWithBrowser(home.env, home.workspace);
    assert.equal(login.code, 0, login.stderr);
    assert.match(login.stdout, /Signed in to “demo”/u);
    assert.equal(login.urls.length, 1);
    assert.deepEqual(oauth.registeredClients, ["client-1"]);
    assert.deepEqual(oauth.grants, ["authorization_code"]);
    // Stored only as Keychain-keyed ciphertext; the key is in the (stand-in) Keychain, not the file.
    const file = join(home.home, ".orvlet", "v2", "credentials.json");
    const onDisk = await readFile(file, "utf8");
    assert.doesNotMatch(onDisk, /at-1-|rt-1-/u);
    const records = JSON.parse(onDisk) as Record<string, string>;
    const mcpValues = Object.entries(records).filter(([key]) => key.startsWith("mcp:oauth:"));
    assert.ok(mcpValues.length > 0);
    for (const [, value] of mcpValues) assert.match(value, /^enc:kc:v1:/u);

    // Signing in again reuses the stored sign-in: no new browser authorization.
    const again = await loginWithBrowser(home.env, home.workspace);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(again.urls.length, 0);

    // Logout removes the sign-in; the next login asks the browser again.
    const logout = await runCli(["mcp", "logout", "demo"], { env: home.env, cwd: home.workspace });
    assert.equal(logout.code, 0, logout.stderr);
    assert.match(logout.stdout, /Signed out of “demo”/u);
    const afterLogout = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    assert.deepEqual(Object.keys(afterLogout).filter((key) => key.startsWith("mcp:oauth:")), []);
    const third = await loginWithBrowser(home.env, home.workspace);
    assert.equal(third.code, 0, third.stderr);
    assert.equal(third.urls.length, 1);
  } finally {
    await oauth.close();
    await home.cleanup();
  }
});

test("without an OS credential store, `orvlet mcp login` stops before registering a client", async () => {
  const oauth = await startOAuthMcpFixture();
  const home = await createIsolatedHome();
  // ORVLET_ENV=test without a stand-in folder: there is no store at all.
  const env = { ...home.env, ORVLET_TEST_KEYCHAIN_DIR: "" };
  try {
    assert.equal((await runCli(["mcp", "add", "demo", "--url", oauth.mcpUrl], { env, cwd: home.workspace })).code, 0);
    const login = await runCli(["mcp", "login", "demo", "--no-browser"], { env, cwd: home.workspace, timeoutMs: 30_000 });
    assert.equal(login.code, 1);
    assert.match(login.stderr, /Could not sign in to “demo” \(oauth_authorization_failed\)/u);
    assert.deepEqual(oauth.registeredClients, []);
    assert.doesNotMatch(login.stderr, /authorize\?/u);
  } finally {
    await oauth.close();
    await home.cleanup();
  }
});
