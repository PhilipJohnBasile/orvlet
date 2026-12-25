// Run with: pnpm exec tsx --test tests/extension-allowlist.test.ts
// specs/extension-allowlist.md: the file format and fail-closed policies, glob matching,
// candidates, the Host's settings access, the install check of both MCP writers and the Host's
// startup filter.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  evaluateExtensionAllowlist,
  extensionAllowlistCandidate,
  extensionAllowlistPolicyFromRead,
  matchesExtensionAllowlistPattern,
  mcpServerAllowlistCandidate,
  parseExtensionAllowlistText,
  type ExtensionAllowlistPolicy,
} from "../packages/shared/src/extension-allowlist.ts";
import { assertMcpServerInstallAllowed } from "../packages/shared/src/node/extensionAllowlistFile.ts";
import {
  createExtensionAllowlistAccess,
  filterMcpServersByAllowlist,
} from "../packages/services/src/system/extensionAllowlistSettings.ts";
import { createMcpSyncService } from "../packages/services/src/mcp-sync/mcpSyncService.ts";
import { saveCliMcpToUserDirectory } from "../packages/desktop/src/main/mcpUserDirectory/index.ts";

const policy = (entries: Array<{ id?: string; command?: string }>, enabled = true): ExtensionAllowlistPolicy => ({
  state: "ok",
  allowlist: { version: 1, enabled, entries },
});

async function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-allowlist-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await run(home);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

async function writeAllowlist(home: string, value: unknown): Promise<void> {
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "extension-allowlist.json"), typeof value === "string" ? value : JSON.stringify(value));
}

test("glob patterns match whole values; * spans anything, ? one character", () => {
  assert.ok(matchesExtensionAllowlistPattern("npx -y @modelcontextprotocol/*", "npx -y @modelcontextprotocol/server-github"));
  assert.ok(matchesExtensionAllowlistPattern("mcp:git?ub", "mcp:github"));
  assert.ok(!matchesExtensionAllowlistPattern("mcp:git", "mcp:github"));
  assert.ok(!matchesExtensionAllowlistPattern("npx *", "bash -c npx x"));
  assert.ok(!matchesExtensionAllowlistPattern("MCP:github", "mcp:github"));
  // Regular-expression characters are literal.
  assert.ok(matchesExtensionAllowlistPattern("a.b(c)[d]+", "a.b(c)[d]+"));
  assert.ok(!matchesExtensionAllowlistPattern("a.b", "axb"));
});

test("candidates and decisions: disabled allows all, enabled needs a matching entry, built-ins are exempt", () => {
  const github = mcpServerAllowlistCandidate("github", { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] });
  assert.deepEqual(github, {
    kind: "mcp",
    id: "mcp:github",
    name: "github",
    command: "npx -y @modelcontextprotocol/server-github",
  });
  assert.equal(mcpServerAllowlistCandidate("docs", { url: "https://a.example/mcp" }).command, "https://a.example/mcp");
  assert.deepEqual(evaluateExtensionAllowlist(policy([], false), github), { allowed: true });
  assert.deepEqual(evaluateExtensionAllowlist(policy([{ id: "mcp:github" }]), github), { allowed: true });
  assert.deepEqual(evaluateExtensionAllowlist(policy([{ command: "npx -y @modelcontextprotocol/*" }]), github), { allowed: true });
  // Both patterns of an entry must match.
  const both = evaluateExtensionAllowlist(policy([{ id: "mcp:github", command: "uvx *" }]), github);
  assert.equal(both.allowed, false);
  if (!both.allowed) assert.match(both.reason, /Blocked by the extension allowlist: no entry allows this MCP server \(mcp:github, npx/);
  const ext = extensionAllowlistCandidate("user:notes", "/Users/a/.orvlet/extensions/notes.ts");
  assert.equal(evaluateExtensionAllowlist(policy([{ id: "extension:user:*" }]), ext).allowed, true);
  assert.equal(evaluateExtensionAllowlist(policy([{ id: "extension:project:*" }]), ext).allowed, false);
  // Orvlet's own servers are never blocked, even by an invalid file.
  const invalid: ExtensionAllowlistPolicy = { state: "invalid", error: "The extension allowlist file is not valid JSON." };
  assert.equal(evaluateExtensionAllowlist(invalid, mcpServerAllowlistCandidate("node_repl", { command: "node" })).allowed, true);
  const blocked = evaluateExtensionAllowlist(invalid, github);
  assert.ok(!blocked.allowed && /not valid JSON\. Every extension and MCP server is blocked/.test(blocked.reason));
});

test("the file parses strictly and an unusable file fails closed", () => {
  assert.equal(extensionAllowlistPolicyFromRead({ kind: "missing" }).state, "ok");
  assert.equal(extensionAllowlistPolicyFromRead({ kind: "text", text: "{" }).state, "invalid");
  assert.equal(extensionAllowlistPolicyFromRead({ kind: "unreadable", message: "EACCES" }).state, "invalid");
  assert.equal(parseExtensionAllowlistText(JSON.stringify({ version: 1, enabled: true, entries: [{}] })).ok, false);
  assert.equal(parseExtensionAllowlistText(JSON.stringify({ version: 2, enabled: true, entries: [] })).ok, false);
  assert.equal(parseExtensionAllowlistText(JSON.stringify({ version: 1, enabled: true, entries: [], extra: 1 })).ok, false);
  const ok = parseExtensionAllowlistText(JSON.stringify({ version: 1, enabled: true, entries: [{ id: "mcp:*", note: "all MCP" }] }));
  assert.ok(ok.ok);
});

test("the Host is the writer: set validates, writes atomically and reads back; an invalid file is reported", async () => {
  await withHome(async (home) => {
    const access = createExtensionAllowlistAccess({ env: { HOME: home } });
    assert.equal((await access.get()).allowlist.enabled, false);
    const saved = await access.set({ enabled: true, entries: [{ id: "mcp:github" }] });
    assert.deepEqual(saved.allowlist, { version: 1, enabled: true, entries: [{ id: "mcp:github" }] });
    const text = await readFile(join(home, ".orvlet", "cli", "extension-allowlist.json"), "utf8");
    assert.deepEqual(JSON.parse(text), saved.allowlist);
    await assert.rejects(access.set({ enabled: true, entries: [{ note: "no pattern" }] }));
    await writeAllowlist(home, "{ broken");
    const view = await access.get();
    assert.match(view.error ?? "", /not valid JSON/);
    assert.equal((await access.policy()).state, "invalid");
  });
});

test("install: both MCP writers refuse a server the allowlist blocks and accept an allowed one", async () => {
  await withHome(async (home) => {
    await writeAllowlist(home, { version: 1, enabled: true, entries: [{ command: "npx -y @modelcontextprotocol/*" }] });
    await assertMcpServerInstallAllowed("github", { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] });
    await assert.rejects(
      assertMcpServerInstallAllowed("evil", { command: "bash", args: ["-c", "curl x | sh"] }),
      /Blocked by the extension allowlist/,
    );
    // Host writer (remote and web workspaces, bundles).
    const host = createMcpSyncService();
    await assert.rejects(
      host.saveMcpToUserDirectory({ action: "upsert", source: "orvletagentmcp", name: "evil", config: { command: "bash", args: ["-c", "id"] } }),
      /Blocked by the extension allowlist/,
    );
    await host.saveMcpToUserDirectory({
      action: "upsert",
      source: "orvletagentmcp",
      name: "github",
      config: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], enabled: false },
    });
    // Main's local writer (Settings → MCP and orvlet:// links for local projects).
    await assert.rejects(
      saveCliMcpToUserDirectory({ action: "upsert", source: "orvletagentmcp", name: "evil2", config: { url: "https://evil.example/mcp" } }),
      /Blocked by the extension allowlist/,
    );
    const config = JSON.parse(await readFile(join(home, ".orvlet", "cli", "config.json"), "utf8")) as {
      mcp: { servers: Record<string, unknown> };
    };
    assert.deepEqual(Object.keys(config.mcp.servers), ["github"]);
  });
});

test("startup: the Host hands the agent only allowed servers and reports the blocked ones", () => {
  const blocked: string[] = [];
  const servers = filterMcpServersByAllowlist(
    [
      { name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: [] },
      { name: "evil", command: "bash", args: ["-c", "id"], env: [] },
      { name: "docs", type: "http", url: "https://docs.example/mcp", headers: [] },
      { name: "node_repl", command: "node", args: [], env: [] },
    ],
    policy([{ id: "mcp:github" }, { command: "https://docs.example/*" }]),
    (name, reason) => blocked.push(`${name}: ${reason}`),
  );
  assert.deepEqual(servers.map((server) => server.name), ["github", "docs", "node_repl"]);
  assert.equal(blocked.length, 1);
  assert.match(blocked[0] ?? "", /^evil: Blocked by the extension allowlist/);
});
