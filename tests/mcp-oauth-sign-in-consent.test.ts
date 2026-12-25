// Run with: pnpm exec tsx --test tests/mcp-oauth-sign-in-consent.test.ts
// MCP OAuth sign-in consent (specs/mcp-oauth-storage.md, "Sign-in consent"; specs/mcp-presets.md):
// against the local OAuth MCP fixture on 127.0.0.1, `signInConsent: "ask"` stops before discovery,
// dynamic client registration, PKCE authorization and the token endpoint; `"allowed"` signs in;
// a stored sign-in keeps working under "ask", and a revoked one asks again. The configuration
// schemas of the desktop, the session protocol and the CLI accept only "ask" and "allowed".
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  orvletMcpOAuthCredentialsRequestParamsSchema,
  orvletMcpOAuthCredentialsResponseSchema,
} from "../packages/shared/src/mcp-oauth-credentials.ts";
import { orvletProtocolMcpServerSchema } from "../packages/shared/src/orvlet-protocol/index.ts";
import { convertToOrvletAgentMcpServer } from "../packages/shared/src/mcp.ts";
import { createMcpOAuthCredentialHost } from "../packages/services/src/credential/mcpOAuthCredentialHost.ts";
import { createCredentialCipherProvider } from "../packages/services/src/credential/providers/credentialCipherProvider.ts";
import { createHostMcpOAuthCredentialStore, createMcpAdapter } from "../apps/orvlet-cli/packages/adapters/src/mcp/index.ts";
import { OrvletConfigFileSchema } from "../apps/orvlet-cli/packages/adapters/src/config/schema.ts";
import { withLoginSignInConsent } from "../apps/orvlet-cli/packages/cli/src/mcp-config/login.ts";
import {
  canAllowMcpSignIn,
  EMPTY_FORM,
  formToConfig,
  registryDraftToForm,
  withMcpSignInConsentAllowed,
} from "../packages/ui/src/settings/mcpSettingsShared.ts";
import { mcpPresetToServerDraft } from "../packages/shared/src/mcp-presets.ts";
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

const OAUTH_PATHS = /^(GET|POST) \/(\.well-known|register|authorize|token)/u;

test("sign-in consent: ask stops before discovery and registration; allowed signs in", async () => {
  const oauth = await startOAuthMcpFixture();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-consent-"));
  const host = createMcpOAuthCredentialHost({
    filePath: join(dir, ".orvlet", "v2", "credentials.json"),
    cipherProvider: createCredentialCipherProvider({ encryption: osEncryption }),
  });
  const wire: string[] = [];
  let requestId = 0;
  const credentialStore = createHostMcpOAuthCredentialStore({
    env: { ORVLET_DATA_BASE_DIR: dir },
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
  const config = (signInConsent: "ask" | "allowed") =>
    ({ type: "http", url: oauth.mcpUrl, oauth: { type: "authorization_code", signInConsent } }) as never;
  try {
    const asking = adapter();
    try {
      const status = await asking.connectServer("demo", config("ask"));
      assert.equal(status.status, "failed", JSON.stringify(status));
      assert.equal(status.failureKind, "oauth_consent_required");
      // The adapter is shared by the desktop agent and the standalone CLI: the message names the
      // remedy of each host instead of only the desktop's.
      assert.match(status.error ?? "", /has not registered a client or started a sign-in/u);
      assert.match(status.error ?? "", /orvlet mcp login demo/u);
      assert.match(status.error ?? "", /Allow sign-in in Settings → MCP/u);
      assert.doesNotMatch(status.error ?? "", /; choose Allow sign-in/u);
      assert.equal(status.authorization, undefined);
    } finally {
      await asking.close();
    }
    assert.deepEqual(oauth.registeredClients, [], "no dynamic client registration");
    assert.deepEqual(oauth.grants, []);
    assert.deepEqual(authorizationUrls, [], "no authorization URL");
    assert.deepEqual(oauth.requests.filter((request) => OAUTH_PATHS.test(request)), [], oauth.requests.join(", "));
    assert.ok(!wire.includes("mutate"), "nothing was written to the sign-in store");

    const allowed = adapter();
    try {
      assert.equal((await allowed.connectServer("demo", config("allowed"))).status, "connected");
    } finally {
      await allowed.close();
    }
    assert.equal(oauth.registeredClients.length, 1);
    assert.deepEqual(oauth.grants, ["authorization_code"]);
    assert.equal(authorizationUrls.length, 1);

    // Consent is not part of the record key: the stored sign-in is used under "ask" too.
    const stored = adapter();
    try {
      assert.equal((await stored.connectServer("demo", config("ask"))).status, "connected");
    } finally {
      await stored.close();
    }
    assert.equal(oauth.registeredClients.length, 1);

    // A revoked grant needs a new sign-in, which "ask" does not start.
    oauth.revokeGrants();
    const revoked = adapter();
    try {
      const status = await revoked.connectServer("demo", config("ask"));
      assert.equal(status.failureKind, "oauth_consent_required");
    } finally {
      await revoked.close();
    }
    assert.equal(oauth.registeredClients.length, 1, "no new registration without consent");
    assert.equal(authorizationUrls.length, 1);
  } finally {
    await oauth.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the desktop, protocol and CLI configurations accept only ask and allowed", () => {
  const server = (signInConsent: unknown) => ({
    name: "demo",
    type: "http",
    url: "https://mcp.example.org/mcp",
    headers: [],
    oauth: { type: "authorization_code", signInConsent },
  });
  assert.equal(orvletProtocolMcpServerSchema.safeParse(server("ask")).success, true);
  assert.equal(orvletProtocolMcpServerSchema.safeParse(server("allowed")).success, true);
  assert.equal(orvletProtocolMcpServerSchema.safeParse(server("yes")).success, false);

  const cli = (signInConsent: unknown) =>
    OrvletConfigFileSchema.safeParse({
      mcp: { servers: { demo: { type: "http", url: "https://mcp.example.org/mcp", oauth: { type: "authorization_code", signInConsent } } } },
    }).success;
  assert.equal(cli("ask"), true);
  assert.equal(cli("allowed"), true);
  assert.equal(cli("always"), false);

  const desktop = (signInConsent: unknown) =>
    convertToOrvletAgentMcpServer("demo", {
      type: "http",
      url: "https://mcp.example.org/mcp",
      oauth: { type: "authorization_code", signInConsent } as never,
    });
  assert.deepEqual(desktop("ask")?.oauth, { type: "authorization_code", signInConsent: "ask" });
  assert.deepEqual(desktop("allowed")?.oauth, { type: "authorization_code", signInConsent: "allowed" });
  // An unrecognized value fails closed: it is read as "ask", never as "no consent needed".
  assert.deepEqual(desktop("sure")?.oauth, { type: "authorization_code", signInConsent: "ask" });
  assert.equal(orvletProtocolMcpServerSchema.safeParse(desktop("sure")).success, true);
});

test("orvlet mcp login and Settings record consent without touching other settings", () => {
  const asking = {
    type: "http" as const,
    url: "https://mcp.example.org/mcp",
    headers: { "X-Team": "core" },
    oauth: { type: "authorization_code" as const, clientId: "orvlet", signInConsent: "ask" as const },
  };
  assert.deepEqual(withLoginSignInConsent(asking), {
    ...asking,
    oauth: { ...asking.oauth, signInConsent: "allowed" },
  });
  assert.equal(asking.oauth.signInConsent, "ask", "the login does not change the stored configuration");
  const plain = { type: "http" as const, url: "https://mcp.example.org/mcp" };
  assert.equal(withLoginSignInConsent(plain), plain);

  assert.deepEqual(withMcpSignInConsentAllowed({ ...asking, enabled: true }), {
    ...asking,
    enabled: true,
    oauth: { ...asking.oauth, signInConsent: "allowed" },
  });
  const server = {
    id: "orvletagentmcp:demo",
    name: "demo",
    config: asking,
    enabled: true,
    status: "error" as const,
    failureKind: "oauth_consent_required" as const,
    source: "orvletagentmcp" as const,
    scope: "user" as const,
  };
  assert.equal(canAllowMcpSignIn(server), true);
  assert.equal(canAllowMcpSignIn({ ...server, enabled: false }), false);
  assert.equal(canAllowMcpSignIn({ ...server, failureKind: "oauth_authorization_failed" }), false);
  assert.equal(canAllowMcpSignIn({ ...server, config: withMcpSignInConsentAllowed(asking) }), false);
  // A hand-typed value the agent reads as "ask" must not leave the user without Allow sign-in.
  for (const typed of ["Ask", "yes", "ASK", "allow"]) {
    const config = { ...asking, oauth: { ...asking.oauth, signInConsent: typed as never } };
    assert.equal(canAllowMcpSignIn({ ...server, config }), true, typed);
    assert.deepEqual(withMcpSignInConsentAllowed(config).oauth, { ...asking.oauth, signInConsent: "allowed" });
  }
});

test("a server saved from a preset reaches the agent asking for consent", () => {
  const draft = mcpPresetToServerDraft({
    name: "docs",
    server: { type: "http", url: "https://mcp.example.org/mcp", oauth: { clientId: "orvlet" } },
    secretInputs: [],
  });
  const config = formToConfig({ ...EMPTY_FORM, ...registryDraftToForm(draft) });
  assert.deepEqual(config.oauth, { type: "authorization_code", clientId: "orvlet", signInConsent: "ask" });
  const wire = orvletProtocolMcpServerSchema.parse(convertToOrvletAgentMcpServer("docs", config));
  assert.deepEqual("oauth" in wire ? wire.oauth : undefined, {
    type: "authorization_code",
    clientId: "orvlet",
    signInConsent: "ask",
  });
});
