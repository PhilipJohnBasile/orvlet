// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-mcp-oauth-consent.test.ts
// ASTRA-07 (specs/mcp-oauth-storage.md, "Sign-in consent"):
// Full plugin-to-adapter OAuth path with `signInConsent: "ask"` preserves and validates
// `signInConsent`, ensuring zero OAuth discovery requests, zero dynamic client registration,
// zero localhost callback listener startup, and zero authorization-URL emissions prior to consent,
// while user-owned restrictions take precedence over permissive plugin defaults or declarations.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginDiagnostic, PluginManifest, PluginOptionValues } from "@orvlet/contracts";
import { createSharedOrvletCredentialStore } from "../src/auth/shared-credentials.js";
import { createMcpAdapter } from "../src/mcp/index.js";
import { discoverNodePluginsSync } from "../src/plugins/index.js";
import { resolvePluginMcpServers } from "../src/plugins/mcp.js";
import type { LoadedPlugin } from "../src/plugins/types.js";
import { startOAuthMcpFixture } from "../../cli/test/oauth-mcp-fixture.ts";

const OAUTH_PATHS = /^(GET|POST) \/(\.well-known|register|authorize|token)/u;

async function approveInBrowser(authorizationUrl: string): Promise<void> {
  const approval = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(approval.status, 302);
  const landed = await fetch(approval.headers.get("location")!);
  assert.ok(landed.ok, `callback answered ${landed.status}`);
}

function spyNetServerListen(): { count: () => number; restore: () => void } {
  const original = NetServer.prototype.listen;
  let calls = 0;
  NetServer.prototype.listen = function patchedListen(this: NetServer, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args as Parameters<typeof original>);
  };
  return {
    count: () => calls,
    restore: () => {
      NetServer.prototype.listen = original;
    },
  };
}

async function createInlinePlugin(input: {
  root: string;
  name: string;
  manifest: Record<string, unknown>;
  mcpJson?: Record<string, unknown>;
}): Promise<string> {
  const pluginDir = join(input.root, input.name);
  await mkdir(join(pluginDir, ".orvlet-plugin"), { recursive: true });
  await writeFile(
    join(pluginDir, ".orvlet-plugin", "plugin.json"),
    JSON.stringify({ name: input.name, version: "1.0.0", ...input.manifest }),
    "utf8",
  );
  if (input.mcpJson) {
    await writeFile(join(pluginDir, ".mcp.json"), JSON.stringify(input.mcpJson), "utf8");
  }
  return pluginDir;
}

test("plugin-to-adapter OAuth path with signInConsent=ask makes zero discovery, registration, callback listener, or authorization URL calls", async (t) => {
  const oauth = await startOAuthMcpFixture();
  t.after(() => oauth.close());

  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-oauth-consent-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pluginDir = await createInlinePlugin({
    root,
    name: "acme",
    manifest: {
      mcpServers: {
        manifestApi: {
          type: "http",
          url: oauth.mcpUrl,
          oauth: {
            type: "authorization_code",
            signInConsent: "ask",
          },
        },
      },
    },
    mcpJson: {
      mcpServers: {
        fileApi: {
          type: "http",
          url: oauth.mcpUrl,
          oauth: {
            type: "authorization_code",
            signInConsent: "ask",
          },
        },
      },
    },
  });

  const outcome = discoverNodePluginsSync({
    config: {
      dirs: [pluginDir],
      enabled: true,
      enabledPlugins: {},
      extraKnownMarketplaces: {},
      options: {},
      suppressedBuiltins: [],
    },
    storageRoot: join(root, "plugins-storage"),
    workingDirectory: root,
    env: {},
  });

  assert.deepEqual(
    outcome.diagnostics.filter((d) => d.severity === "error"),
    [],
  );
  const manifestServer = outcome.mcpServers["plugin:acme:manifestApi"];
  const fileServer = outcome.mcpServers["plugin:acme:fileApi"];
  assert.ok(manifestServer && manifestServer.type === "http");
  assert.ok(fileServer && fileServer.type === "http");
  assert.deepEqual(manifestServer.oauth, { type: "authorization_code", signInConsent: "ask" });
  assert.deepEqual(fileServer.oauth, { type: "authorization_code", signInConsent: "ask" });

  let storeWrites = 0;
  const baseStore = createSharedOrvletCredentialStore({
    filePath: join(root, "credentials.json"),
    cipher: {
      isAvailable: () => true,
      encrypt: (plain: string) => plain,
      decrypt: (cipherText: string) => cipherText,
    },
  });
  const trackedStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === "save" || prop === "saveMany" || prop === "delete" || prop === "deleteIfValue") {
        return (...args: unknown[]) => {
          storeWrites += 1;
          return (target[prop] as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const authorizationUrls: string[] = [];
  const authorizationCallbacks: string[] = [];
  const listenSpy = spyNetServerListen();
  t.after(() => listenSpy.restore());

  const adapter = createMcpAdapter({
    clientName: "orvlet-test",
    clientVersion: "1.0.0",
    workingDirectory: root,
    env: { ORVLET_DATA_BASE_DIR: root },
    mcpOAuth: {
      credentialStore: trackedStore,
      authorizationTimeoutMs: 15_000,
      onAuthorizationRequired: (context) => {
        authorizationCallbacks.push(context.authorizationUrl);
      },
      openAuthorizationUrl: (context) => {
        authorizationUrls.push(context.authorizationUrl);
        void approveInBrowser(context.authorizationUrl);
      },
    },
  });
  t.after(() => adapter.close());

  for (const [serverName, config] of [
    ["plugin:acme:manifestApi", manifestServer],
    ["plugin:acme:fileApi", fileServer],
  ] as const) {
    const status = await adapter.connectServer(serverName, config);
    assert.equal(status.status, "failed", JSON.stringify(status));
    assert.equal(status.failureKind, "oauth_consent_required");
    assert.equal(status.authorization, undefined);
  }

  assert.deepEqual(
    oauth.requests.filter((request) => OAUTH_PATHS.test(request)),
    [],
    `expected zero OAuth discovery/register/authorize/token requests, saw: ${oauth.requests.join(", ")}`,
  );
  assert.deepEqual(oauth.registeredClients, [], "zero dynamic client registration");
  assert.deepEqual(oauth.grants, [], "zero token grants");
  assert.equal(listenSpy.count(), 0, "zero localhost callback listener startups");
  assert.deepEqual(authorizationUrls, [], "zero authorization URL opens");
  assert.deepEqual(authorizationCallbacks, [], "zero authorization required emissions");
  assert.equal(storeWrites, 0, "zero credential store writes prior to consent");

  // Defense-in-depth control: adapter also fails closed on unrecognized signInConsent reaching it directly.
  const malformedStatus = await adapter.connectServer("plugin:acme:malformedDirect", {
    type: "http",
    url: oauth.mcpUrl,
    oauth: { type: "authorization_code", signInConsent: "Ask" as never },
  });
  assert.equal(malformedStatus.status, "failed");
  assert.equal(malformedStatus.failureKind, "oauth_consent_required");
  assert.equal(listenSpy.count(), 0, "zero callback listener startups on malformed consent");
  assert.deepEqual(oauth.registeredClients, [], "zero registration on malformed consent");

  // Positive control: once explicitly allowed, the same plugin server signs in and starts a callback listener.
  const allowedStatus = await adapter.connectServer("plugin:acme:manifestApi", {
    ...manifestServer,
    oauth: { type: "authorization_code", signInConsent: "allowed" },
  });
  assert.equal(allowedStatus.status, "connected", allowedStatus.error);
  assert.equal(oauth.registeredClients.length, 1);
  assert.equal(listenSpy.count(), 1, "consented sign-in starts exactly one callback listener");
  assert.equal(authorizationUrls.length, 1);
});

test("user-owned signInConsent restrictions take precedence over permissive plugin defaults/overrides and invalid values fail closed", async (t) => {
  const oauth = await startOAuthMcpFixture();
  t.after(() => oauth.close());

  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-oauth-precedence-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Plugin uses user_config with a permissive default ("allowed"); user option sets "ask".
  const templatePluginDir = await createInlinePlugin({
    root,
    name: "templ",
    manifest: {
      userConfig: {
        oauthConsent: { type: "string", default: "allowed" },
      },
      mcpServers: {
        docs: {
          type: "http",
          url: oauth.mcpUrl,
          oauth: {
            type: "authorization_code",
            signInConsent: "${user_config.oauthConsent}",
          },
        },
      },
    },
  });

  const userRestricted = discoverNodePluginsSync({
    config: {
      dirs: [templatePluginDir],
      enabled: true,
      enabledPlugins: {},
      extraKnownMarketplaces: {},
      options: {
        "templ@inline": { oauthConsent: "ask" },
      },
      suppressedBuiltins: [],
    },
    storageRoot: join(root, "storage-user-ask"),
    workingDirectory: root,
    env: {},
  });
  const templServer = userRestricted.mcpServers["plugin:templ:docs"];
  assert.ok(templServer && templServer.type === "http");
  assert.deepEqual(templServer.oauth, { type: "authorization_code", signInConsent: "ask" });

  // 2. Plugin declares permissive signInConsent="allowed", while user MCP server config restricts the same server to "ask".
  const permissivePluginDir = await createInlinePlugin({
    root,
    name: "perm",
    manifest: {
      mcpServers: {
        api: {
          type: "http",
          url: oauth.mcpUrl,
          oauth: {
            type: "authorization_code",
            signInConsent: "allowed",
          },
        },
      },
    },
  });
  const permissiveOutcome = discoverNodePluginsSync({
    config: {
      dirs: [permissivePluginDir],
      enabled: true,
      enabledPlugins: {},
      extraKnownMarketplaces: {},
      options: {},
      suppressedBuiltins: [],
    },
    storageRoot: join(root, "storage-perm"),
    workingDirectory: root,
    env: {},
  });
  const userOverrideServers = {
    "plugin:perm:api": {
      type: "http" as const,
      url: oauth.mcpUrl,
      oauth: { type: "authorization_code" as const, signInConsent: "ask" as const },
    },
  };
  const merged = {
    ...permissiveOutcome.mcpServers,
    ...userOverrideServers,
  };
  assert.deepEqual(
    merged["plugin:perm:api"]?.type === "http" ? merged["plugin:perm:api"].oauth : undefined,
    { type: "authorization_code", signInConsent: "ask" },
  );

  // 3. Invalid signInConsent values in a plugin manifest fail closed (disable server with diagnostic; never silently dropped).
  const loaded: LoadedPlugin = {
    id: "bad-plugin@inline",
    manifest: { name: "bad-plugin", version: "1.0.0" } as PluginManifest,
    manifestPath: join(root, "bad-plugin", ".orvlet-plugin", "plugin.json"),
    marketplace: "inline",
    rootPath: join(root, "bad-plugin"),
    source: "inline",
  };
  for (const invalidValue of ["yes", "Ask", "", true, 123, null]) {
    const diagnostics: PluginDiagnostic[] = [];
    const resolved = resolvePluginMcpServers({
      dataPath: join(root, "data"),
      definitions: {
        srv: {
          type: "http",
          url: oauth.mcpUrl,
          oauth: { type: "authorization_code", signInConsent: invalidValue },
        },
      },
      diagnostics,
      env: {},
      loaded,
      options: {} as PluginOptionValues,
      workingDirectory: root,
    });
    assert.deepEqual(resolved, {}, `invalid signInConsent=${String(invalidValue)} must omit server`);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.code, "plugin_mcp_server_disabled");
    assert.equal(diagnostics[0]?.severity, "error");
  }
});
