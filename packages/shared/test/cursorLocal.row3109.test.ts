// Run with: pnpm exec tsx --test packages/shared/test/cursorLocal.row3109.test.ts
// Row 3109 (specs/cursor-local-agent-row3109.md): Cursor parameterized model parsing, URL
// sanitization, read-only guards, and read-only on-disk MCP/plugin discovery with secret redaction.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  formatCursorParameterizedModel,
  isCursorReadOnlyMode,
  isCursorReadOnlyToolKind,
  parseCursorParameterizedModel,
  sanitizeCursorMcpUrl,
} from "../src/cursor-local.js";
import { discoverCursorDiskConfig } from "../src/cursor-local-node.js";

test("Cursor parameterized model parser and formatter handle valid bracket syntax and malformed strings", () => {
  const parsed = parseCursorParameterizedModel("claude-opus-4-8[context=1m,effort=high,fast=false]");
  assert.equal(parsed.baseModel, "claude-opus-4-8");
  assert.deepEqual(parsed.parameters, { context: "1m", effort: "high", fast: "false" });

  assert.equal(
    formatCursorParameterizedModel("claude-opus-4-8[effort=low]", {
      fast: "true",
      effort: "high",
      context: "1m",
    }),
    "claude-opus-4-8[context=1m,effort=high,fast=true]",
  );

  // Malformed syntax degrades safely without throwing or mangling.
  const malformed = parseCursorParameterizedModel("custom-model[unclosed");
  assert.equal(malformed.baseModel, "custom-model[unclosed");
  assert.deepEqual(malformed.parameters, {});
});

test("sanitizeCursorMcpUrl strips credentials, query strings, and fragments", () => {
  const clean = sanitizeCursorMcpUrl("https://user:super-secret-pass@mcp.example.com/v1/sse/?token=leak-me#frag");
  assert.equal(clean.url, "https://mcp.example.com/v1/sse");
  assert.equal(clean.hadSecrets, true);

  const plain = sanitizeCursorMcpUrl("http://127.0.0.1:8787/mcp");
  assert.equal(plain.url, "http://127.0.0.1:8787/mcp");
  assert.equal(plain.hadSecrets, false);

  const invalid = sanitizeCursorMcpUrl("file:///etc/passwd");
  assert.equal(invalid.url, undefined);
});

test("read-only tool kind and mode allowlists are strictly fail-closed", () => {
  for (const ok of ["read", "search", "think", "fetch", "READ"]) {
    assert.equal(isCursorReadOnlyToolKind(ok), true);
  }
  for (const blocked of ["edit", "delete", "move", "execute", "switch_mode", "other", "", undefined]) {
    assert.equal(isCursorReadOnlyToolKind(blocked), false);
  }
  assert.equal(isCursorReadOnlyMode("ask"), true);
  assert.equal(isCursorReadOnlyMode("plan"), true);
  assert.equal(isCursorReadOnlyMode("agent"), false);
  assert.equal(isCursorReadOnlyMode("yolo"), false);
});

test("discoverCursorDiskConfig reads user + project MCP/plugins, skips symlink escapes, and withholds all secret values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-cursor-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeHome = join(root, "home");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(join(fakeHome, ".cursor", "plugins", "user-kit", ".cursor-plugin"), { recursive: true });
  await mkdir(join(workspace, ".cursor", "plugins", "repo-helper"), { recursive: true });
  await mkdir(outside, { recursive: true });

  const CANARY_ENV = "sk-cursor-env-canary-99999";
  const CANARY_HEADER = "Bearer cursor-header-canary-88888";
  const CANARY_URL_SECRET = "url-query-secret-77777";
  const CANARY_ARG_SECRET = "arg-token-secret-66666";
  const CANARY_AUTH = "cursor-private-session-jwt-55555";

  // Private Cursor auth file that Orvlet must NEVER read or expose.
  await writeFile(join(fakeHome, ".cursor", "auth.json"), JSON.stringify({ accessToken: CANARY_AUTH }));

  // User ~/.cursor/mcp.json
  await writeFile(
    join(fakeHome, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        docs: {
          command: "/usr/local/bin/mcp-docs",
          args: ["--api-key", CANARY_ARG_SECRET],
          env: { DOCS_API_KEY: CANARY_ENV, LOG_LEVEL: "info" },
        },
        remote: {
          type: "sse",
          url: `https://mcp.example.org/events?api_key=${CANARY_URL_SECRET}`,
          headers: { Authorization: CANARY_HEADER },
        },
        paused: {
          command: "npx",
          args: ["-y", "example-mcp"],
          disabled: true,
        },
        broken: {
          args: ["missing-command"],
        },
      },
    }),
  );

  // User plugin manifest + plugin mcp.json
  await writeFile(
    join(fakeHome, ".cursor", "plugins", "user-kit", ".cursor-plugin", "plugin.json"),
    JSON.stringify({
      id: "user-kit",
      name: "User Kit",
      version: "1.2.0",
      description: "Read-only helper plugin",
    }),
  );
  await writeFile(
    join(fakeHome, ".cursor", "plugins", "user-kit", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "kit-server": { command: "kit-mcp" },
      },
    }),
  );

  // Project .cursor/mcp.json
  await writeFile(
    join(workspace, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-db": {
          url: "http://127.0.0.1:4321/mcp",
          headers: { "X-Repo-Secret": CANARY_HEADER },
        },
      },
    }),
  );

  // Project plugin with malformed JSON + symlink escape plugin
  await writeFile(join(workspace, ".cursor", "plugins", "repo-helper", "plugin.json"), "{ invalid json");
  await writeFile(join(outside, "plugin.json"), JSON.stringify({ name: "Escaped Plugin" }));
  await symlink(outside, join(workspace, ".cursor", "plugins", "escaped-link"));

  const summary = await discoverCursorDiskConfig({
    homeDirectory: fakeHome,
    workspacePath: workspace,
  });

  const serialized = JSON.stringify(summary);
  for (const canary of [CANARY_ENV, CANARY_HEADER, CANARY_URL_SECRET, CANARY_ARG_SECRET, CANARY_AUTH]) {
    assert.equal(serialized.includes(canary), false, `canary secret must never appear in discovery output: ${canary}`);
  }

  const byName = new Map(summary.mcpServers.map((s) => [s.name, s]));
  assert.equal(byName.get("docs")?.transport, "stdio");
  assert.equal(byName.get("docs")?.command, "mcp-docs");
  assert.deepEqual(byName.get("docs")?.envKeys, ["DOCS_API_KEY", "LOG_LEVEL"]);
  assert.equal(byName.get("docs")?.hasRedactedSecrets, true);
  assert.equal(byName.get("docs")?.status, "configured");

  assert.equal(byName.get("remote")?.transport, "sse");
  assert.equal(byName.get("remote")?.url, "https://mcp.example.org/events");
  assert.deepEqual(byName.get("remote")?.headerKeys, ["Authorization"]);
  assert.equal(byName.get("remote")?.hasRedactedSecrets, true);

  assert.equal(byName.get("paused")?.status, "disabled");
  assert.equal(byName.get("broken")?.status, "invalid");
  assert.equal(byName.get("repo-db")?.scope, "project");
  assert.equal(byName.get("kit-server")?.scope, "user");

  const pluginsById = new Map(summary.plugins.map((p) => [p.id, p]));
  assert.equal(pluginsById.get("user-kit")?.version, "1.2.0");
  assert.deepEqual(pluginsById.get("user-kit")?.mcpServerNames, ["kit-server"]);
  assert.equal(pluginsById.get("repo-helper")?.status, "invalid");
  assert.equal(pluginsById.has("Escaped Plugin"), false, "symlink escaping workspace must be skipped");
  assert.ok(summary.diagnostics.some((d) => /links outside the project/u.test(d)));
});

test("discoverCursorDiskConfig returns empty lists and zero diagnostics when .cursor directories do not exist", async (t) => {
  const emptyRoot = await mkdtemp(join(tmpdir(), "orvlet-cursor-empty-"));
  t.after(() => rm(emptyRoot, { recursive: true, force: true }));
  const summary = await discoverCursorDiskConfig({
    homeDirectory: emptyRoot,
    workspacePath: emptyRoot,
  });
  assert.deepEqual(summary.mcpServers, []);
  assert.deepEqual(summary.plugins, []);
  assert.deepEqual(summary.diagnostics, []);
});
