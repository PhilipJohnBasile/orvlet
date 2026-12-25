// Row 3114: OpenCode's existing HTTP server (specs/external-agents.md, "OpenCode's existing
// server"). Run with:
// pnpm exec tsx --test packages/services/test/opencodeServer.row3114.test.ts
import assert from "node:assert/strict";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { createCredentialService } from "../src/credential/credentialService.js";
import { createServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OPENCODE_SERVER_CREDENTIAL_PREFIX,
  classifyOpenCodeServerVersion,
  openCodeAgentForMode,
  openCodeServerCredentialKey,
} from "@orvlet/shared/opencode-server";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";
import type { ICredentialService } from "../src/credential/credential.js";

interface Recorded {
  path: string;
  authorization?: string;
}

function memoryCredentials() {
  const values = new Map<string, string>();
  const service = {
    load: async (key: string) => values.get(key) ?? null,
    loadStored: async (key: string) => values.get(key) ?? null,
    save: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  } satisfies Pick<ICredentialService, "load" | "loadStored" | "save" | "delete">;
  return { service, values };
}

async function tempEnvironment(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-opencode-server-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  return { home, configPath: join(home, ".orvlet", "cli", "external-agents.json"), env: { HOME: home, PATH: bin } };
}

interface ScriptedState {
  version: string;
  /** 0 = current 2.x routes; 1 = 1.x routes; 2 = health 404 with /api/info; 3 = /api/health (2.0). */
  api: 0 | 1 | 2 | 3;
  password: string | undefined;
  failCommands: boolean;
  redirectHealth: boolean;
}

function json(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

async function scriptedServer(t: test.TestContext) {
  const state: ScriptedState = { version: "2.2.5", api: 0, password: "secret", failCommands: false, redirectHealth: false };
  const requests: Recorded[] = [];
  const expected = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const authorization = request.headers.authorization;
    requests.push({ path: url.pathname, ...(authorization ? { authorization } : {}) });
    if (state.password !== undefined && authorization !== expected(state.password)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }
    if (url.pathname === "/global/health") {
      if (state.redirectHealth) {
        response.writeHead(302, { location: "http://127.0.0.1:1/steal" });
        response.end();
        return;
      }
      if (state.api === 2) {
        json(response, 404, { error: "not found" });
        return;
      }
      if (state.api === 3) {
        json(response, 404, { error: "not found" });
        return;
      }
      json(response, 200, { healthy: true, version: state.version });
      return;
    }
    if (url.pathname === "/api/health") {
      if (state.api !== 3) {
        json(response, 404, { error: "not found" });
        return;
      }
      json(response, 200, { healthy: true, version: state.version, pid: 1 });
      return;
    }
    if (url.pathname === "/api/info") {
      if (state.api !== 0 && state.api !== 2) {
        json(response, 404, { error: "not found" });
        return;
      }
      json(response, 200, { version: state.version });
      return;
    }
    if (state.api === 1 || state.api === 2) {
      if (url.pathname === "/config/providers") {
        json(response, 200, {
          providers: [
            {
              id: "anthropic",
              name: "Anthropic",
              models: { "claude-sonnet-5": { id: "claude-sonnet-5", name: "Claude Sonnet 5" } },
            },
          ],
          default: { anthropic: "claude-sonnet-5" },
        });
        return;
      }
      if (url.pathname === "/command" && !state.failCommands) {
        json(response, 200, [{ name: "init", description: "guided AGENTS.md setup" }]);
        return;
      }
      if (url.pathname === "/skill") {
        json(response, 200, [{ name: "review", description: "Review changes" }]);
        return;
      }
      if (url.pathname === "/agent") {
        json(response, 200, [
          { name: "build", mode: "primary" },
          { name: "plan", mode: "primary" },
        ]);
        return;
      }
    } else {
      const jsonV2 = (response: ServerResponse, status: number, data: unknown) =>
        json(response, status, { location: { directory: "/synthetic" }, data });
      if (url.pathname === "/api/provider") {
        jsonV2(response, 200, [{ id: "anthropic", name: "Anthropic", activation: "auto", package: "x" }]);
        return;
      }
      if (url.pathname === "/api/model") {
        jsonV2(response, 200, [
          { id: "claude-sonnet-5", providerID: "anthropic", name: "Claude Sonnet 5" },
        ]);
        return;
      }
      if (url.pathname === "/api/command" && !state.failCommands) {
        jsonV2(response, 200, [{ name: "init", description: "guided AGENTS.md setup" }]);
        return;
      }
      if (url.pathname === "/api/skill") {
        jsonV2(response, 200, [{ id: "review", name: "review", description: "Review changes" }]);
        return;
      }
      if (url.pathname === "/api/agent") {
        jsonV2(response, 200, [
          { id: "build", name: "build", mode: "primary" },
          { id: "plan", name: "plan", mode: "primary" },
        ]);
        return;
      }
    }
    json(response, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no scripted server address");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { state, requests, url: `http://127.0.0.1:${address.port}` };
}

test("version gate: 2.x supported, 1.x limited from 1.14.19, older refused", () => {
  assert.equal(classifyOpenCodeServerVersion("2.2.5").support, "supported");
  assert.equal(classifyOpenCodeServerVersion("2.2.5").line, "2");
  assert.equal(classifyOpenCodeServerVersion("v1.14.19").support, "limited");
  assert.equal(classifyOpenCodeServerVersion("1.14.18").support, "unsupported");
  assert.equal(classifyOpenCodeServerVersion("1.4.14").support, "unsupported");
  assert.equal(classifyOpenCodeServerVersion("").support, "unsupported");
  assert.equal(classifyOpenCodeServerVersion("nightly").support, "unsupported");
});

test("Plan mode maps to the plan agent and every other mode to build", () => {
  assert.equal(openCodeAgentForMode("plan"), "plan");
  assert.equal(openCodeAgentForMode("PLAN"), "plan");
  assert.equal(openCodeAgentForMode("build"), "build");
  assert.equal(openCodeAgentForMode("auto"), "build");
  assert.equal(openCodeAgentForMode(undefined), "build");
});

test("a 2.x server is saved with an opaque credential reference and refreshed on demand", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });

  const saved = await service.saveOpenCodeServer({ id: "opencode", url: `${scripted.url}/`, password: "secret" });
  assert.equal(saved.status.configured, true);
  assert.equal(saved.status.hasPassword, true);
  assert.equal(saved.status.version, "2.2.5");
  assert.equal(saved.status.support, "supported");
  assert.equal(saved.status.planAgent, "plan");
  assert.equal(scripted.requests[0]?.path, "/global/health");
  assert.equal(scripted.requests[0]?.authorization, `Basic ${Buffer.from("opencode:secret").toString("base64")}`);

  const raw = await readFile(configPath, "utf8");
  assert.equal(raw.includes("secret"), false, "the password never reaches external-agents.json");
  const parsed = JSON.parse(raw) as { opencodeServers: Record<string, { url: string; credentialRef: string }> };
  const key = openCodeServerCredentialKey("opencode", scripted.url);
  assert.equal(parsed.opencodeServers.opencode?.credentialRef, key);
  assert.equal(credentials.values.get(key), "secret");

  const listed = await service.listAgents();
  const opencode = listed.agents.find((agent) => agent.id === "opencode");
  assert.equal(opencode?.openCodeServer?.configured, true);
  assert.equal(opencode?.openCodeServer?.hasPassword, true);
  const before = scripted.requests.length;
  await service.listAgents();
  assert.equal(scripted.requests.length, before, "listing never probes the server");

  const refreshed = await service.refreshOpenCodeServer({ id: "opencode" });
  assert.equal(refreshed.refreshError, undefined);
  assert.equal(refreshed.catalog?.line, "2");
  assert.equal(refreshed.catalog?.models.length, 1);
  assert.equal(refreshed.catalog?.commands.length, 1);
  assert.equal(refreshed.catalog?.skills.length, 1);
  assert.equal(refreshed.catalog?.agents.map((agent) => agent.id).join(","), "build,plan");

  scripted.state.failCommands = true;
  const failed = await service.refreshOpenCodeServer({ id: "opencode" });
  assert.ok(failed.refreshError);
  assert.equal(failed.catalog?.models.length, 1, "the last successful catalog is retained");
  assert.equal(credentials.values.has(key), true);
  assert.equal((await readFile(configPath, "utf8")).includes("secret"), false);
});

test("a wrong password writes nothing and is reported as an authentication failure", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  await assert.rejects(
    service.saveOpenCodeServer({ id: "opencode", url: scripted.url, password: "wrong" }),
    /rejected the password/u,
  );
  assert.equal(credentials.values.size, 0);
  await assert.rejects(readFile(configPath, "utf8"), /ENOENT/u);
});

test("an unsupported version is saved and gated, and a 1.x server uses the 1.x routes", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });

  scripted.state.version = "1.14.18";
  const old = await service.saveOpenCodeServer({ id: "opencode", url: scripted.url, password: "secret" });
  assert.equal(old.status.support, "unsupported");
  assert.match(old.status.message, /older than 1\.14\.19/u);
  const raw = JSON.parse(await readFile(configPath, "utf8")) as { opencodeServers: { opencode: { support: string } } };
  assert.equal(raw.opencodeServers.opencode.support, "unsupported");

  scripted.state.version = "1.14.19";
  scripted.state.api = 2;
  const limited = await service.saveOpenCodeServer({ id: "opencode", url: scripted.url });
  assert.equal(limited.status.support, "limited");
  assert.equal(limited.status.line, "1");
  const refreshed = await service.refreshOpenCodeServer({ id: "opencode" });
  assert.equal(refreshed.catalog?.line, "1");
  assert.equal(refreshed.catalog?.models[0]?.providerId, "anthropic");
  assert.ok(scripted.requests.some((request) => request.path === "/api/info"));
  assert.ok(scripted.requests.some((request) => request.path === "/config/providers"));
});

test("a 2.0 server is detected through /api/health", async (t) => {
  const { env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  scripted.state.version = "2.0.3";
  scripted.state.api = 3;
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  const saved = await service.saveOpenCodeServer({ id: "opencode", url: scripted.url, password: "secret" });
  assert.equal(saved.status.version, "2.0.3");
  assert.equal(saved.status.support, "supported");
  assert.ok(scripted.requests.some((request) => request.path === "/api/health"));
});

test("a saved password is scoped to its origin and never sent to another server", async (t) => {
  const { env } = await tempEnvironment(t);
  const first = await scriptedServer(t);
  const second = await scriptedServer(t);
  first.state.password = "first";
  second.state.password = "second";
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });

  await service.saveOpenCodeServer({ id: "opencode", url: first.url, password: "first" });
  const firstKey = openCodeServerCredentialKey("opencode", first.url);
  assert.equal(credentials.values.get(firstKey), "first");

  // Keeping the password while changing origin probes without auth and fails closed.
  await assert.rejects(service.saveOpenCodeServer({ id: "opencode", url: second.url }), /rejected the password/u);
  assert.equal(credentials.values.has(openCodeServerCredentialKey("opencode", second.url)), false);

  await service.saveOpenCodeServer({ id: "opencode", url: second.url, password: "second" });
  const secondKey = openCodeServerCredentialKey("opencode", second.url);
  assert.equal(credentials.values.get(secondKey), "second");
  assert.equal(credentials.values.has(firstKey), false, "the old origin's secret is not kept");
  const secondRequests = second.requests.filter((request) => request.authorization !== undefined);
  assert.ok(secondRequests.every((request) => request.authorization === `Basic ${Buffer.from("opencode:second").toString("base64")}`));
});

test("a redirect is refused instead of forwarding the password", async (t) => {  const { env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  scripted.state.redirectHealth = true;
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  await assert.rejects(
    service.saveOpenCodeServer({ id: "opencode", url: scripted.url, password: "secret" }),
    /redirect/iu,
  );
  assert.equal(credentials.values.size, 0);
});

test("forget server removes the URL and scoped password", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  await service.saveOpenCodeServer({ id: "opencode", url: scripted.url, password: "secret" });
  const key = openCodeServerCredentialKey("opencode", scripted.url);
  assert.equal(credentials.values.has(key), true);

  const removed = await service.removeOpenCodeServer({ id: "opencode" });
  assert.equal(removed.status.configured, false);
  assert.equal(credentials.values.size, 0);
  const raw = JSON.parse(await readFile(configPath, "utf8")) as { opencodeServers?: unknown };
  assert.equal(raw.opencodeServers, undefined);
});

test("the credential namespace is private to the Host's external-agent service", async (t) => {
  await tempEnvironment(t);
  const scripted = await scriptedServer(t);
  assert.ok(openCodeServerCredentialKey("opencode", scripted.url).startsWith(OPENCODE_SERVER_CREDENTIAL_PREFIX));
  const { createRendererCredentialService } = await import("../src/credential/credentialService.js");
  const credentials = memoryCredentials();
  const renderer = createRendererCredentialService({
    ...credentials.service,
    refreshSecretReferences: async () => undefined,
    testSecretReference: async () => false,
  });
  await assert.rejects(renderer.save(openCodeServerCredentialKey("opencode", scripted.url), "secret"), /private/u);
  assert.equal(credentials.values.size, 0);
});

test("only the built-in OpenCode entry accepts a server URL", async (t) => {
  const { env } = await tempEnvironment(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  await assert.rejects(service.saveOpenCodeServer({ id: "codex", url: "http://127.0.0.1:4096" }), /built-in OpenCode entry/u);
});

test("an invalid URL is refused before any request", async (t) => {
  const { env } = await tempEnvironment(t);
  const credentials = memoryCredentials();
  const service = createExternalAgentService({ env, credentials: credentials.service });
  for (const url of ["ftp://127.0.0.1:4096", "http://user:pass@127.0.0.1:4096", "not a url", "http://127.0.0.1:4096?x=1"]) {
    await assert.rejects(service.saveOpenCodeServer({ id: "opencode", url }), /URL|scheme|user name|query/u);
  }
});


test("a recreated Host restores URL, version and private credential reference without probing", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const server = await scriptedServer(t);
  const credentials = memoryCredentials();
  await createExternalAgentService({ env, credentials: credentials.service }).saveOpenCodeServer({ id: "opencode", url: server.url, password: "secret" });
  const count = server.requests.length;
  const restarted = createExternalAgentService({ env, credentials: credentials.service });
  const listed = await restarted.listAgents();
  const status = listed.agents.find((agent) => agent.id === "opencode")?.openCodeServer;
  assert.equal(status?.url, server.url);
  assert.equal(status?.version, "2.2.5");
  assert.equal(status?.hasPassword, true);
  assert.equal(server.requests.length, count);
  assert.doesNotMatch(await readFile(configPath, "utf8"), /secret/u);
  const refreshed = await restarted.refreshOpenCodeServer({ id: "opencode" });
  assert.equal(refreshed.catalog?.models.length, 1);
  assert.equal(refreshed.catalog?.planAgentAvailable, true);
});

test("an edited credential reference cannot load another Host secret", async (t) => {
  const { configPath, env } = await tempEnvironment(t);
  const server = await scriptedServer(t);
  const loaded: string[] = [];
  await writeFile(configPath, JSON.stringify({ version: 1, agents: [], opencodeServers: { opencode: { url: server.url, credentialRef: "provider-key" } } }));
  const service = createExternalAgentService({ env, credentials: { ...memoryCredentials().service, loadStored: async (key) => { loaded.push(key); return "private-provider-secret"; } } });
  await assert.rejects(service.testOpenCodeServer({ id: "opencode" }), /does not match/u);
  assert.deepEqual(loaded, []);
  assert.equal(server.requests.length, 0);
});

test("future major versions are refused rather than borrowing 2.x capabilities", () => {
  assert.equal(classifyOpenCodeServerVersion("3.0.0").support, "unsupported");
});


test("the real credential file encrypts the password through the Host port and reloads it", async (t) => {
  const { configPath, env, home } = await tempEnvironment(t);
  const server = await scriptedServer(t);
  const filePath = join(home, "credentials.json");
  const key = randomBytes(32);
  // Synthetic encryption port: exercises the actual file/cipher path without an OS app launch.
  const encryption = {
    encrypt: async (value: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    decrypt: async (value: string) => {
      const bytes = Buffer.from(value, "base64");
      const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
    },
  };
  await createExternalAgentService({ env, credentials: createCredentialService({ encryption, filePath }) }).saveOpenCodeServer({ id: "opencode", url: server.url, password: "secret" });
  const disk = await readFile(filePath, "utf8");
  assert.match(disk, /enc:os:v1:/u);
  assert.doesNotMatch(disk, /secret/u);
  assert.doesNotMatch(await readFile(configPath, "utf8"), /secret/u);
  const restarted = createExternalAgentService({ env, credentials: createCredentialService({ encryption, filePath }) });
  assert.equal((await restarted.testOpenCodeServer({ id: "opencode" })).status.hasPassword, true);
});


test("a malformed health response fails without trying alternate endpoints", async (t) => {
  const { env } = await tempEnvironment(t);
  const server = await scriptedServer(t);
  server.state.version = "";
  await assert.rejects(createExternalAgentService({ env, credentials: memoryCredentials().service }).saveOpenCodeServer({ id: "opencode", url: server.url, password: "secret" }), /no version/u);
  assert.deepEqual(server.requests.map((request) => request.path), ["/global/health"]);
});

test("without an OS encryption port saving a password fails closed", async (t) => {
  const { env, home, configPath } = await tempEnvironment(t);
  const server = await scriptedServer(t);
  const credentials = createCredentialService({ filePath: join(home, "credentials.json") });
  await assert.rejects(createExternalAgentService({ env, credentials }).saveOpenCodeServer({ id: "opencode", url: server.url, password: "secret" }), /OS credential storage is unavailable/u);
  await assert.rejects(readFile(configPath, "utf8"), /ENOENT/u);
});
