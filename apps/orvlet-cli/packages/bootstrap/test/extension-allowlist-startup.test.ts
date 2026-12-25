// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extension-allowlist-startup.test.ts
// specs/extension-allowlist.md, "Enforcement" at startup in the agent: blocked MCP servers are
// dropped before anything connects, and a blocked extension gets status `blocked` with the reason
// and is not loaded.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listWorkspaceExtensions, loadSessionExtensions } from "../src/extensions/index.ts";
import { filterMcpServerMapByExtensionAllowlist } from "../src/app/mcp-extension-allowlist.ts";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-allowlist-agent-")));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(project, { recursive: true });
  return {
    home,
    project,
    env: { HOME: home } as NodeJS.ProcessEnv,
    writeAllowlist: (value: unknown) =>
      writeFile(join(home, ".orvlet", "cli", "extension-allowlist.json"), typeof value === "string" ? value : JSON.stringify(value)),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

const TOOL = `export default function (orvlet: any) {
  orvlet.registerTool({ name: "ping", description: "Ping.", rating: "read",
    inputSchema: { type: "object", properties: {} }, handler: async () => "pong" });
}`;

test("the agent drops MCP servers the allowlist blocks, whatever their source", async () => {
  const f = await fixture();
  try {
    const servers = {
      github: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      plugin_evil: { type: "stdio", command: "bash", args: ["-c", "id"] },
      docs: { type: "http", url: "https://docs.example/mcp" },
      node_repl: { type: "stdio", command: "node", args: [] },
    };
    // No file: nothing is restricted.
    assert.deepEqual(Object.keys((await filterMcpServerMapByExtensionAllowlist(servers, { env: f.env })).servers), [
      "github",
      "plugin_evil",
      "docs",
      "node_repl",
    ]);
    await f.writeAllowlist({ version: 1, enabled: true, entries: [{ command: "npx -y @modelcontextprotocol/*" }, { id: "mcp:docs" }] });
    const warnings: string[] = [];
    const result = await filterMcpServerMapByExtensionAllowlist(servers, {
      env: f.env,
      logger: { warn: (message, context) => warnings.push(`${message} ${String(context?.server)}`) },
    });
    assert.deepEqual(Object.keys(result.servers), ["github", "docs", "node_repl"]);
    assert.deepEqual(result.blocked.map((entry) => entry.name), ["plugin_evil"]);
    assert.deepEqual(warnings, ["MCP server blocked by the extension allowlist plugin_evil"]);
    // An invalid file blocks every server except Orvlet's built-in ones.
    await f.writeAllowlist("{ nope");
    assert.deepEqual(Object.keys((await filterMcpServerMapByExtensionAllowlist(servers, { env: f.env })).servers), ["node_repl"]);
  } finally {
    await f.cleanup();
  }
});

test("a blocked extension is listed with its reason and not loaded", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.home, ".orvlet", "extensions", "pinger.ts"), TOOL);
    const list = () => listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    const session = () => loadSessionExtensions({ env: f.env, workspacePath: f.project, plugins: [], sessionId: "s1" });
    assert.equal((await list()).extensions[0]?.status, "loaded");
    assert.equal((await session()).port.tools().length, 1);

    await f.writeAllowlist({ version: 1, enabled: true, entries: [{ id: "extension:project:*" }] });
    const blocked = (await list()).extensions[0];
    assert.equal(blocked?.status, "blocked");
    assert.match(blocked?.blockedReason ?? "", /Blocked by the extension allowlist: no entry allows this extension \(extension:user:pinger/);
    assert.equal((await session()).port.tools().length, 0);

    await f.writeAllowlist({ version: 1, enabled: true, entries: [{ id: "extension:user:*" }] });
    assert.equal((await list()).extensions[0]?.status, "loaded");
  } finally {
    await f.cleanup();
  }
});
