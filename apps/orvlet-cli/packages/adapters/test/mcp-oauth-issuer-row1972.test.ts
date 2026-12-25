// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-oauth-issuer-row1972.test.ts
// specs/mcp-oauth-issuer-binding.md (row 1972). Loopback fixture authorization and MCP servers only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSharedOrvletCredentialStore } from "../src/auth/shared-credentials.ts";
import { loadCanonicalCredentials, mcpOAuthCredentialKey, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY } from "../src/mcp/oauth-credentials.ts";
import { runMcpInteractiveAuthorization } from "../src/mcp/oauth-interactive.ts";
import { refreshMcpOAuthTokensUnderLock } from "../src/mcp/oauth-refresh.ts";
import { saveDiscoveryRecord } from "../src/mcp/oauth-shared.ts";
import { startFixture, type AsOptions, type Fixture } from "./mcp-oauth-fixture-row1972.ts";

const KEY = "mcp:oauth:row1972";
const plainCipher = { encrypt: (value: string) => value, decrypt: (value: string) => value };

async function setup(t: TestContext, asOptions: Partial<AsOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-oauth-1972-"));
  const fixture = await startFixture(asOptions);
  const store = createSharedOrvletCredentialStore({ filePath: join(dir, "credentials.json"), cipher: plainCipher });
  t.after(async () => {
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, fixture, store };
}

/** Follows the authorization URL like a browser: the AS redirects to the loopback callback listener. */
const browser = async (context: { authorizationUrl: string }): Promise<void> => {
  const redirect = await fetch(context.authorizationUrl, { redirect: "manual" });
  const location = redirect.headers.get("location");
  assert.ok(location, "authorize must redirect");
  void fetch(location).catch(() => undefined);
};

const signIn = async (fixture: Fixture, store: ReturnType<typeof createSharedOrvletCredentialStore>, config: Record<string, unknown> = {}) =>
  await runMcpInteractiveAuthorization({
    config: { type: "authorization_code", ...config } as never,
    credentialStore: store,
    keyPrefix: KEY,
    serverName: "fixture",
    serverUrl: fixture.mcpUrl,
    openAuthorizationUrl: browser,
    transactionTtlMs: 10_000,
  });

test("a callback with the advertised issuer is exchanged and the tokens are bound to that issuer", async (t) => {
  const { fixture, store } = await setup(t);
  const outcome = await signIn(fixture, store);
  assert.equal(outcome.status, "authorized", JSON.stringify(outcome));
  const stored = await loadCanonicalCredentials(store, KEY);
  assert.equal(stored?.issuer, fixture.asUrl);
  assert.equal(fixture.calls.token, 1);
});

test("a callback without iss is rejected before the token endpoint when the server advertises support", async (t) => {
  const { fixture, store } = await setup(t, { issOnRedirect: "missing" });
  const outcome = await signIn(fixture, store);
  assert.equal(outcome.status, "failed");
  assert.equal(fixture.calls.token, 0);
  assert.equal(await loadCanonicalCredentials(store, KEY), undefined);
});

test("a callback with another issuer, or a repeated iss, is rejected before the token endpoint", async (t) => {
  for (const issOnRedirect of ["other", "twice"] as const) {
    const { fixture, store } = await setup(t, { issOnRedirect });
    const outcome = await signIn(fixture, store);
    assert.equal(outcome.status, "failed", issOnRedirect);
    assert.equal(fixture.calls.token, 0, issOnRedirect);
    assert.equal(await loadCanonicalCredentials(store, KEY), undefined);
  }
});

test("without advertised support a missing iss is accepted but a wrong iss is still rejected", async (t) => {
  const accepted = await setup(t, { issParameterSupported: false, issOnRedirect: "missing" });
  assert.equal((await signIn(accepted.fixture, accepted.store)).status, "authorized");
  const rejected = await setup(t, { issParameterSupported: false, issOnRedirect: "other" });
  assert.equal((await signIn(rejected.fixture, rejected.store)).status, "failed");
  assert.equal(rejected.fixture.calls.token, 0);
});

test("a refresh never sends the refresh token to an issuer other than the one the sign-in is bound to", async (t) => {
  const { fixture, store } = await setup(t);
  assert.equal((await signIn(fixture, store)).status, "authorized");
  const before = await loadCanonicalCredentials(store, KEY);
  assert.ok(before?.tokens.refresh_token);
  // The same URL now reports a different issuer (the server moved to another authorization server).
  const other = await startFixture();
  t.after(() => other.close());
  fixture.resource.authorizationServer = other.asUrl;
  await saveDiscoveryRecord(store, KEY, { authorizationServerUrl: fixture.asUrl }, 0); // stale: forces rediscovery
  const tokenCallsBefore = fixture.calls.token;
  await assert.rejects(
    refreshMcpOAuthTokensUnderLock({ credentialStore: store, keyPrefix: KEY, reactive: true, serverName: "fixture", serverUrl: fixture.mcpUrl }),
    (error: Error & { reason?: string }) => error.reason === "issuer_changed",
  );
  assert.equal(fixture.calls.token, tokenCallsBefore, "no token request reached the bound server");
  assert.equal(other.calls.token, 0, "no token request reached the new issuer");
  assert.equal(await store.load(mcpOAuthCredentialKey(KEY, MCP_OAUTH_CANONICAL_CREDENTIALS_KEY)), null, "bound tokens are invalidated");
});

test("a refresh to the bound issuer still works and keeps the binding", async (t) => {
  const { fixture, store } = await setup(t);
  assert.equal((await signIn(fixture, store)).status, "authorized");
  const token = await refreshMcpOAuthTokensUnderLock({ credentialStore: store, keyPrefix: KEY, reactive: true, serverName: "fixture", serverUrl: fixture.mcpUrl });
  assert.equal(token, "at-2");
  assert.equal(fixture.calls.refreshGrants, 1);
  assert.equal((await loadCanonicalCredentials(store, KEY))?.issuer, fixture.asUrl);
});

test("with clientMetadataUrl and a CIMD-capable server the URL is the client_id and nothing is registered", async (t) => {
  const { fixture, store } = await setup(t, { cimdSupported: true });
  const clientMetadataUrl = "https://client.example/orvlet/client.json";
  assert.equal((await signIn(fixture, store, { clientMetadataUrl })).status, "authorized");
  assert.equal(fixture.calls.register, 0);
  assert.deepEqual(fixture.calls.authorizeClientIds, [clientMetadataUrl]);
  assert.deepEqual(fixture.calls.tokenClientIds, [clientMetadataUrl]);
});

test("without CIMD support, or without a configured URL, dynamic registration is used and no client id is invented", async (t) => {
  const noSupport = await setup(t, { cimdSupported: false });
  assert.equal((await signIn(noSupport.fixture, noSupport.store, { clientMetadataUrl: "https://client.example/c.json" })).status, "authorized");
  assert.equal(noSupport.fixture.calls.register, 1);
  const noUrl = await setup(t, { cimdSupported: true });
  assert.equal((await signIn(noUrl.fixture, noUrl.store)).status, "authorized");
  assert.equal(noUrl.fixture.calls.register, 1);
  assert.deepEqual(noUrl.fixture.calls.authorizeClientIds, ["registered-client"]);
});

test("a non-HTTPS or root-path clientMetadataUrl is a configuration error", async () => {
  const { OrvletConfigFileSchema } = await import("../src/config/schema.ts");
  const parse = (clientMetadataUrl: string) =>
    OrvletConfigFileSchema.safeParse({
      mcp: { servers: { s: { type: "http", url: "https://mcp.example/mcp", oauth: { type: "authorization_code", clientMetadataUrl } } } },
    }).success;
  assert.equal(parse("http://x.example/c.json"), false);
  assert.equal(parse("https://x.example/"), false);
  assert.equal(parse("https://x.example/c.json"), true);
});
