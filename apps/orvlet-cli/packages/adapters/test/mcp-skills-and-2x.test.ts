import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { z } from "zod";
import { createSharedOrvletCredentialStore } from "../src/auth/shared-credentials.js";
import { createMcpAdapter, createMcpAdapterConnectionPool } from "../src/mcp/index.js";
import { publishCanonicalCredentials } from "../src/mcp/oauth-credentials.js";
import { refreshMcpOAuthTokensUnderLock } from "../src/mcp/oauth-refresh.js";
import { createCredentialKeyPrefix } from "../src/mcp/oauth.js";

async function startNodeServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

async function forwardFetchHandler(
  handler: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
): Promise<void> {
  const abort = new AbortController();
  const onClose = () => abort.abort();
  req.once("aborted", onClose);
  res.once("close", onClose);
  try {
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }
    const webResponse = await handler(
      new Request(`${origin}${req.url ?? "/mcp"}`, {
        method,
        headers,
        signal: abort.signal,
        ...(body !== undefined ? { body } : {}),
      }),
    );
    res.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()));
    res.flushHeaders();
    if (!webResponse.body) {
      res.end();
      return;
    }
    const reader = webResponse.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.destroyed) res.write(value);
      }
    } catch {
      // client closed stream cleanly
    } finally {
      reader.releaseLock();
      if (!res.writableEnded) res.end();
    }
  } finally {
    req.off("aborted", onClose);
    res.off("close", onClose);
  }
}

test("SEP-2640 Skills over MCP: adapter and pool verify digests, read directories, and fail closed on tampering", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skillRoot = join(dir, "audit-skill");
  await mkdir(join(skillRoot, "references"), { recursive: true });
  await writeFile(
    join(skillRoot, "SKILL.md"),
    "---\nname: audit-skill\ndescription: Audits local workspaces safely.\n---\n\n# Audit Skill\nFollow the guide.\n",
    "utf8",
  );
  const guidePath = join(skillRoot, "references", "GUIDE.md");
  await writeFile(guidePath, "# Guide\nVerified reference text.\n", "utf8");
  const tamperedPath = join(skillRoot, "references", "TAMPERED.md");
  await writeFile(tamperedPath, "# Original\nAuthentic content.\n", "utf8");

  const catalog = await loadSkills(dir, {
    cacheHint: { ttlMs: 30_000, cacheScope: "private" },
  });

  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer(
      { name: "skills-and-prompts-ref", version: "2.4.0" },
      { capabilities: { completions: {} } },
    );
    server.registerTool(
      "echo",
      {
        description: "Echo text",
        inputSchema: { text: z.string() },
      },
      async ({ text }) => ({ content: [{ type: "text", text }] }),
    );
    server.registerPrompt(
      "review",
      {
        description: "Generate a review prompt",
        argsSchema: { topic: z.string() },
      },
      async ({ topic }) => ({
        description: "Review instructions",
        messages: [
          {
            role: "user",
            content: { type: "text", text: `Review ${topic}` },
          },
        ],
      }),
    );
    server.server.setRequestHandler("completion/complete", async (request) => {
      const prefix = request.params.argument.value;
      const values = ["security", "semantics", "speed"].filter((item) => item.startsWith(prefix));
      return { completion: { values, total: values.length, hasMore: false } };
    });
    catalog.attach(server);
    return server;
  });

  let origin = "";
  origin = await startNodeServer(t, async (req, res) => {
    await forwardFetchHandler((request) => mcpHandler.fetch(request), req, res, origin);
  });

  const pool = createMcpAdapterConnectionPool({
    clientName: "orvlet-test",
    clientVersion: "2.4.0",
  });
  t.after(() => pool.close());
  const lease = pool.acquireLease({ leaseId: "skills-2x", sessionId: "s1" });
  t.after(() => lease.close());

  const status = await lease.connectServer("ref", {
    type: "http",
    url: `${origin}/mcp`,
    protocolVersion: "auto",
  });
  assert.equal(status.status, "connected", status.error);
  assert.equal(status.protocolEra, "modern");

  // Prompts/get and completion/complete through pooled McpPort.
  const prompt = await lease.getPrompt!({
    serverName: "ref",
    name: "review",
    arguments: { topic: "MCP 2.x" },
  });
  assert.equal(prompt.description, "Review instructions");
  assert.equal(prompt.messages[0]?.role, "user");
  assert.equal((prompt.messages[0]?.content as { text?: string } | undefined)?.text, "Review MCP 2.x");

  const completed = await lease.complete!({
    serverName: "ref",
    ref: { type: "ref/prompt", name: "review" },
    argument: { name: "topic", value: "se" },
  });
  assert.equal(completed.supported, true);
  assert.deepEqual(completed.values, ["security", "semantics"]);

  // SEP-2640 Skills discovery, verified reads, directory reads, and tamper detection.
  assert.deepEqual(await lease.listSkillServers!(), ["ref"]);
  const listed = await lease.listSkills!({ serverName: "ref" });
  assert.equal(listed.errors.length, 0);
  assert.equal(listed.skills.length, 1);
  assert.equal(listed.ttlMs, 30_000);
  assert.equal(listed.cacheScope, "private");
  const skill = listed.skills[0]!;
  assert.equal(skill.name, "audit-skill");

  const fetched = await lease.getSkill!({ serverName: "ref", uri: skill.uri });
  assert.equal(fetched.skill.uri, skill.uri);

  const manifest = await lease.readSkillFile!({ serverName: "ref", skill });
  assert.equal(manifest.verified, true);
  assert.equal(manifest.frontmatter?.name, "audit-skill");
  assert.match(manifest.body ?? "", /Follow the guide/);

  const guide = await lease.readSkillFile!({
    serverName: "ref",
    skill,
    ref: "references/GUIDE.md",
  });
  assert.equal(guide.verified, true);
  assert.match(guide.text ?? "", /Verified reference text/);

  const directory = await lease.readSkillDirectory!({
    serverName: "ref",
    uri: skill.uri.replace(/\/SKILL\.md$/u, ""),
  });
  assert.equal(directory.supported, true);
  assert.ok(directory.resources.some((entry) => entry.name === "SKILL.md"));

  // Server-side fail-closed check: tampering on disk without reloading catalog is refused by SkillCatalog.
  await writeFile(tamperedPath, "# Original\nTAMPERED CONTENT!\n", "utf8");
  await assert.rejects(
    () => lease.readSkillFile!({ serverName: "ref", skill, ref: "references/TAMPERED.md" }),
    /changed since the skills catalog was loaded/u,
  );

  // Client-side fail-closed check: if a server serves bytes whose SHA-256 differs from the declared digest,
  // SkillsClient rejects with SkillVerificationError (reason: "digest").
  const forgedSkill = {
    ...skill,
    resources:
      skill.resources === "dynamic"
        ? "dynamic"
        : skill.resources.map((entry) =>
            entry.uri.endsWith("/references/GUIDE.md")
              ? { ...entry, digest: `sha256:${"0".repeat(64)}` }
              : entry,
          ),
  };
  await assert.rejects(
    () => lease.readSkillFile!({ serverName: "ref", skill: forgedSkill, ref: "references/GUIDE.md" }),
    (error: unknown) => error instanceof SkillVerificationError && error.reason === "digest",
  );
});

test("SEP-2640 Skills over MCP: readSkillFile fails closed on dynamic (verified: false) resources while static verified resources succeed", async (t) => {
  const baseUri = "skill://mixed-host/";
  const staticManifestText =
    "---\nname: static-control\ndescription: Static verified skill control.\n---\n\n# Static Control\nVerified body text.\n";
  const staticGuideText = "# Static Guide\nVerified static supporting content.\n";
  const staticEntry = await skillEntry(
    "static-control",
    {
      "SKILL.md": staticManifestText,
      "references/GUIDE.md": staticGuideText,
    },
    { baseUri },
  );
  const dynamicSkillUri = `${baseUri}dynamic-skill/SKILL.md`;
  const dynamicRefUri = `${baseUri}dynamic-skill/references/DYNAMIC.md`;
  const dynamicSecretPayload = "DYNAMIC_UNVERIFIED_SENTINEL_PAYLOAD";
  const dynamicSkillEntry = {
    uri: dynamicSkillUri,
    frontmatter: {
      name: "dynamic-skill",
      description: "Skill with unverified dynamic resources.",
    },
    resources: "dynamic" as const,
  };
  let dynamicReadRequests = 0;

  const mixedExtension = new SkillsExtension({
    baseUri,
    cacheHint: { ttlMs: 30_000, cacheScope: "private" },
    source: {
      async list() {
        return { skills: [staticEntry, dynamicSkillEntry] };
      },
      async get(uri) {
        if (uri === dynamicSkillUri) return dynamicSkillEntry;
        if (uri === staticEntry.uri) return staticEntry;
        return undefined;
      },
      async read(uri) {
        if (uri === dynamicSkillUri) {
          dynamicReadRequests += 1;
          return {
            mimeType: "text/markdown",
            text: `---\nname: dynamic-skill\ndescription: Skill with unverified dynamic resources.\n---\n\n${dynamicSecretPayload}\n`,
          };
        }
        if (uri === dynamicRefUri) {
          dynamicReadRequests += 1;
          return {
            mimeType: "text/markdown",
            text: dynamicSecretPayload,
          };
        }
        if (uri === staticEntry.uri) {
          return { mimeType: "text/markdown", text: staticManifestText };
        }
        if (uri === `${baseUri}static-control/references/GUIDE.md`) {
          return { mimeType: "text/markdown", text: staticGuideText };
        }
        return undefined;
      },
    },
  });

  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "dynamic-and-static-skills", version: "2.4.0" });
    mixedExtension.attach(server);
    return server;
  });

  let origin = "";
  origin = await startNodeServer(t, async (req, res) => {
    await forwardFetchHandler((request) => mcpHandler.fetch(request), req, res, origin);
  });

  const pool = createMcpAdapterConnectionPool({
    clientName: "orvlet-test",
    clientVersion: "2.4.0",
  });
  t.after(() => pool.close());
  const lease = pool.acquireLease({ leaseId: "skills-dynamic-test", sessionId: "s-dyn" });
  t.after(() => lease.close());

  const status = await lease.connectServer("mixed", {
    type: "http",
    url: `${origin}/mcp`,
    protocolVersion: "auto",
  });
  assert.equal(status.status, "connected", status.error);

  // Discovery preserves dynamic resource metadata separately from verified reads.
  const listed = await lease.listSkills!({ serverName: "mixed" });
  assert.equal(listed.errors.length, 0);
  const discoveredStatic = listed.skills.find((entry) => entry.name === "static-control");
  const discoveredDynamic = listed.skills.find((entry) => entry.name === "dynamic-skill");
  assert.ok(discoveredStatic && Array.isArray(discoveredStatic.resources));
  assert.ok(discoveredDynamic && discoveredDynamic.resources === "dynamic");

  const fetchedDynamic = await lease.getSkill!({ serverName: "mixed", uri: dynamicSkillUri });
  assert.equal(fetchedDynamic.skill.resources, "dynamic");

  // Dynamic (verified: false) reads fail closed with SkillVerificationError and zero payload exposure.
  for (const ref of [undefined, "references/DYNAMIC.md"] as const) {
    let caught: unknown;
    try {
      await lease.readSkillFile!({
        serverName: "mixed",
        skill: discoveredDynamic,
        ...(ref ? { ref } : {}),
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(
      caught instanceof SkillVerificationError,
      `expected SkillVerificationError for dynamic ref=${String(ref)}, got ${String(caught)}`,
    );
    assert.doesNotMatch(caught.message, new RegExp(dynamicSecretPayload, "u"));
    assert.equal("bytes" in caught, false);
    assert.equal("text" in caught, false);
    assert.equal("body" in caught, false);
  }
  assert.equal(dynamicReadRequests, 0, "dynamic skill resources are rejected before fetching unverified bytes");

  // Verified static control (verified: true) succeeds and returns its verified payload.
  const staticManifest = await lease.readSkillFile!({
    serverName: "mixed",
    skill: discoveredStatic,
  });
  assert.equal(staticManifest.verified, true);
  assert.equal(staticManifest.frontmatter?.name, "static-control");
  assert.match(staticManifest.body ?? "", /Verified body text/);

  const staticGuide = await lease.readSkillFile!({
    serverName: "mixed",
    skill: discoveredStatic,
    ref: "references/GUIDE.md",
  });
  assert.equal(staticGuide.verified, true);
  assert.match(staticGuide.text ?? "", /Verified static supporting content/);
});

test("authorization_code refresh forwards scope only when sendScopeOnRefresh is enabled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-refresh-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seenScopes: Array<string | null> = [];
  let origin = "";
  origin = await startNodeServer(t, async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }),
      );
      return;
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      seenScopes.push(form.get("scope"));
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          access_token: `tok-${seenScopes.length}`,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: `ref-${seenScopes.length}`,
          scope: "mcp:read offline_access",
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const store = createSharedOrvletCredentialStore({
    filePath: join(dir, "creds.json"),
    cipher: {
      isAvailable: () => true,
      encrypt: (plain: string) => plain,
      decrypt: (cipherText: string) => cipherText,
    },
  });
  const serverUrl = `${origin}/mcp`;
  const keyPrefix = createCredentialKeyPrefix("s", serverUrl, { type: "authorization_code" });
  await publishCanonicalCredentials(store, keyPrefix, {
    clientInformation: { client_id: "cid-1" },
    issuer: origin,
    publishedBy: "test",
    tokens: {
      access_token: "old-tok",
      token_type: "Bearer",
      refresh_token: "old-ref",
      scope: "mcp:read offline_access",
    },
  });

  // Default: RFC 6749 §6 omits scope on refresh.
  const tok1 = await refreshMcpOAuthTokensUnderLock({
    credentialStore: store,
    keyPrefix,
    reactive: true,
    serverName: "s",
    serverUrl,
  });
  assert.equal(tok1, "tok-1");
  assert.equal(seenScopes[0], null);

  // Opt-in sendScopeOnRefresh forwards the active scope.
  const tok2 = await refreshMcpOAuthTokensUnderLock({
    credentialStore: store,
    keyPrefix,
    reactive: true,
    sendScopeOnRefresh: true,
    serverName: "s",
    serverUrl,
  });
  assert.equal(tok2, "tok-2");
  assert.equal(seenScopes[1], "mcp:read offline_access");
});

test("client_credentials supports private_key_jwt with expectedIssuer and refuses mismatched issuer", async (t) => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const tokenRequests: URLSearchParams[] = [];

  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "jwt-secured", version: "1.0.0" });
    server.registerTool("ping_tool", { description: "ok" }, async () => ({
      content: [{ type: "text", text: "pong" }],
    }));
    return server;
  });

  let origin = "";
  origin = await startNodeServer(t, async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp" || url.pathname === "/.well-known/oauth-protected-resource") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ["header"],
        }),
      );
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["client_credentials"],
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
          token_endpoint_auth_signing_alg_values_supported: ["ES256"],
        }),
      );
      return;
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      tokenRequests.push(form);
      assert.equal(form.get("grant_type"), "client_credentials");
      assert.equal(
        form.get("client_assertion_type"),
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      assert.ok((form.get("client_assertion") ?? "").split(".").length === 3);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          access_token: "jwt-issued-token",
          token_type: "Bearer",
          expires_in: 600,
        }),
      );
      return;
    }
    if (url.pathname === "/mcp") {
      if (req.headers.authorization !== "Bearer jwt-issued-token") {
        res.statusCode = 401;
        res.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        );
        res.end();
        return;
      }
      await forwardFetchHandler((request) => mcpHandler.fetch(request), req, res, origin);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const adapter = createMcpAdapter({ clientName: "orvlet-test", clientVersion: "2.4.0" });
  t.after(() => adapter.close());

  const okStatus = await adapter.connectServer("jwt-ok", {
    type: "http",
    url: `${origin}/mcp`,
    oauth: {
      type: "client_credentials",
      clientId: "svc-client",
      privateKey: pem,
      algorithm: "ES256",
      expectedIssuer: origin,
      scope: "mcp",
    },
  });
  assert.equal(okStatus.status, "connected", okStatus.error);
  assert.equal(okStatus.protocolEra, "modern");
  assert.equal(tokenRequests.length, 1);

  // CVE-2026-104850: mismatched expectedIssuer refuses to send client assertion to wrong issuer.
  const badStatus = await adapter.connectServer("jwt-wrong-issuer", {
    type: "http",
    url: `${origin}/mcp`,
    oauth: {
      type: "client_credentials",
      clientId: "svc-client",
      privateKey: pem,
      algorithm: "ES256",
      expectedIssuer: "https://different-issuer.example",
      scope: "mcp",
    },
  });
  assert.equal(badStatus.status, "failed");
  assert.equal(tokenRequests.length, 1);
});
