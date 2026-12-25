// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/agents-mcp-config.test.ts
// specs/config-inheritance.md "Sources": Orvlet's MCP servers include `~/.agents/mcp.json` and the
// workspace `.agents/mcp.json`. Per scope, like Settings → MCP, the `.orvlet` servers win when that
// scope declares any; otherwise the `.agents` servers reach the task runtime. HOME is a temporary
// folder for the whole file, so the user's real ~/.agents and ~/.orvlet are never read.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-agents-mcp-home-")));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { createConfig } = await import("../src/config/config-factory.ts");

const silentLoggerFactory = {
  createLogger() {
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: () => logger,
    };
    return logger;
  },
} as never;

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
}

async function reset(): Promise<string> {
  await rm(join(home, ".agents"), { recursive: true, force: true });
  await rm(join(home, ".orvlet"), { recursive: true, force: true });
  const workspace = join(home, `workspace-${Math.random().toString(36).slice(2)}`);
  await mkdir(workspace, { recursive: true });
  return workspace;
}

function load(workspace: string) {
  return createConfig({ env: {}, workingDirectory: workspace, loggerFactory: silentLoggerFactory });
}

test.after(async () => {
  await rm(home, { recursive: true, force: true });
});

test("~/.agents/mcp.json servers reach the runtime config when ~/.orvlet/cli/config.json has none", async () => {
  const workspace = await reset();
  await writeJson(join(home, ".agents", "mcp.json"), {
    mcpServers: {
      notes: { command: "node", args: ["notes.mjs"], env: { A: "1" } },
      remote: { type: "http", url: "https://mcp.example.test/mcp" },
      off: { command: "node", enabled: false },
    },
    unrelated: { ignored: true },
  });
  const result = load(workspace);
  const servers = result.config.mcp.servers ?? {};
  assert.deepEqual(servers.notes, { type: "stdio", command: "node", args: ["notes.mjs"], env: { A: "1" } });
  assert.deepEqual(servers.remote, { type: "http", url: "https://mcp.example.test/mcp" });
  assert.equal(servers.off?.enabled, false, "a disabled entry stays disabled");
  assert.equal(result.sources.mcp.serverSources.notes, "user");
  assert.deepEqual(result.sources.user.mcpServerNames.sort(), ["notes", "off", "remote"]);
});

test("~/.orvlet/cli/config.json servers win over the whole ~/.agents/mcp.json file", async () => {
  const workspace = await reset();
  await writeJson(join(home, ".agents", "mcp.json"), { mcpServers: { notes: { command: "node" } } });
  await writeJson(join(home, ".orvlet", "cli", "config.json"), {
    mcp: { servers: { orvletOwn: { type: "stdio", command: "node" } } },
  });
  const servers = load(workspace).config.mcp.servers ?? {};
  assert.ok(servers.orvletOwn);
  assert.equal(servers.notes, undefined, "same rule as Settings → MCP: .orvlet first, .agents only as fallback");
});

test("the workspace .agents/mcp.json is the project fallback, with stdio cwd resolved in the workspace", async () => {
  const workspace = await reset();
  await writeJson(join(workspace, ".agents", "mcp.json"), {
    mcpServers: { projectTool: { command: "node", cwd: "tools" } },
  });
  const result = load(workspace);
  const server = result.config.mcp.servers?.projectTool;
  assert.equal(server?.type, "stdio");
  assert.equal(server?.type === "stdio" ? server.cwd : undefined, join(workspace, "tools"));
  assert.equal(result.sources.mcp.serverSources.projectTool, "project");

  await writeJson(join(workspace, ".orvlet", "config.json"), {
    mcp: { servers: { projectOwn: { type: "stdio", command: "node" } } },
  });
  const shadowed = load(workspace).config.mcp.servers ?? {};
  assert.ok(shadowed.projectOwn);
  assert.equal(shadowed.projectTool, undefined);
});

test("an invalid .agents file or entry is reported, never fatal, and an explicit user config path skips it", async () => {
  const workspace = await reset();
  await mkdir(join(home, ".agents"), { recursive: true });
  await writeFile(join(home, ".agents", "mcp.json"), "{ not json");
  const broken = load(workspace);
  assert.deepEqual(Object.keys(broken.config.mcp.servers ?? {}), []);
  assert.ok(broken.sources.user.diagnostics.some((diagnostic) => diagnostic.filePath?.endsWith("mcp.json")));

  await writeJson(join(home, ".agents", "mcp.json"), {
    mcpServers: { good: { command: "node" }, bad: { url: 42 } },
  });
  const partial = load(workspace);
  assert.ok(partial.config.mcp.servers?.good);
  assert.equal(partial.config.mcp.servers?.bad, undefined);

  const explicit = createConfig({
    env: {},
    workingDirectory: workspace,
    userConfigPath: join(home, "custom-config.json"),
    loggerFactory: silentLoggerFactory,
  });
  assert.equal(explicit.config.mcp.servers?.good, undefined);
});
