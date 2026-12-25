// Run with: pnpm exec tsx --test tests/claude-code-mcp-reuse.row2597.test.ts
// specs/mcp-claude-code-reuse.md: read-only discovery from a disposable HOME, copy on, remove off.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  listClaudeCodeMcpServers,
  setClaudeCodeMcpServerEnabled,
} from "../packages/desktop/src/main/mcpUserDirectory/claudeCode.ts";

const SECRET = "sk-row2597-secret-value";
const STDIO = { type: "stdio", command: "node", args: ["server.js", "--flag"], env: { TOKEN: SECRET } };

async function withHome(files: Record<string, unknown | string>, body: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "row2597-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(home, path, ".."), { recursive: true });
      await writeFile(join(home, path), typeof content === "string" ? content : JSON.stringify(content));
    }
    await body(home);
  } finally {
    process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("lists servers from both files, off by default, without secrets", async () => {
  await withHome(
    {
      ".claude.json": { mcpServers: { alpha: STDIO, web: { type: "http", url: "https://u:p@host.example/mcp?key=abc" } }, projects: { "/x": { mcpServers: { hidden: STDIO } } } },
      ".claude/settings.json": { mcpServers: { beta: { command: "npx" }, alpha: { command: "other" } } },
    },
    async () => {
      const list = await listClaudeCodeMcpServers();
      assert.deepEqual(list.map((s) => s.name), ["alpha", "beta", "web"]);
      assert.ok(list.every((s) => !s.enabled));
      assert.equal(list[0]!.summary, "node (2 arguments)");
      assert.equal(list[2]!.transport, "http");
      assert.equal(list[2]!.summary, "https://host.example/mcp");
      assert.ok(!JSON.stringify(list).includes(SECRET));
    },
  );
});

test("malformed or missing files give an empty list", async () => {
  await withHome({ ".claude.json": "{not json" }, async () => {
    assert.deepEqual(await listClaudeCodeMcpServers(), []);
  });
});

test("on copies into the Orvlet config, off removes it, Claude Code files are untouched", async () => {
  const original = JSON.stringify({ mcpServers: { alpha: STDIO } });
  await withHome({ ".claude.json": original }, async (home) => {
    await setClaudeCodeMcpServerEnabled("alpha", true);
    const saved = JSON.parse(await readFile(join(home, ".orvlet/cli/config.json"), "utf8"));
    assert.deepEqual(saved.mcp.servers.alpha, STDIO);
    assert.equal((await listClaudeCodeMcpServers())[0]!.enabled, true);
    await setClaudeCodeMcpServerEnabled("alpha", false);
    const after = JSON.parse(await readFile(join(home, ".orvlet/cli/config.json"), "utf8"));
    assert.equal(after.mcp.servers.alpha, undefined);
    assert.equal((await listClaudeCodeMcpServers())[0]!.enabled, false);
    assert.equal(await readFile(join(home, ".claude.json"), "utf8"), original);
  });
});

test("off leaves a hand-written server of the same name alone; unknown names fail", async () => {
  await withHome(
    { ".claude.json": { mcpServers: { alpha: STDIO } }, ".orvlet/cli/config.json": { mcp: { servers: { alpha: { command: "mine" } } } } },
    async (home) => {
      await setClaudeCodeMcpServerEnabled("alpha", false);
      const saved = JSON.parse(await readFile(join(home, ".orvlet/cli/config.json"), "utf8"));
      assert.equal(saved.mcp.servers.alpha.command, "mine");
      await assert.rejects(setClaudeCodeMcpServerEnabled("nope", true), /no MCP server named/);
    },
  );
});
