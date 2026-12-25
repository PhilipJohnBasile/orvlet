// Run with: pnpm exec tsx --test tests/game-tools-mcp-bundled-entry.test.ts
// specs/game-engine-mode.md, "Emulator debugger tools" and "Game tools for the agent": the bundled
// game tools entry Main lists, and the bundling script's self-contained server.mjs answering
// tools/list with no node_modules. The tools themselves are proven against the real emulator and
// compilers in packages/services/test/gameStudioDebugger.row2880.test.ts and nativeEngine tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bundledMcpServerDraft, bundledMcpServerListSchema } from "../packages/shared/src/mcp-bundled-servers.ts";
import { GAME_TOOLS_SERVER_ID, listBundledMcpServers } from "../packages/desktop/src/main/mcpBundledServers/bundledMcpServers.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const work: string[] = [];
after(async () => {
  for (const dir of work) await rm(dir, { recursive: true, force: true });
});
async function temp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  work.push(dir);
  return dir;
}

test("the game tools entry exists only when its bundled script is present and passes the IPC schema", async () => {
  const resources = await temp("orvlet-game-entry-");
  const script = join(resources, "game-tools-mcp", "server.mjs");
  const servers = await listBundledMcpServers({
    resourcesDir: resources,
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    fileExists: async (path) => path === script,
  });
  assert.equal(servers.length, 1);
  assert.doesNotThrow(() => bundledMcpServerListSchema.parse(servers));
  const [server] = servers;
  assert.equal(server!.id, GAME_TOOLS_SERVER_ID);
  assert.deepEqual(server!.args, [script]);
  const draft = bundledMcpServerDraft(server!);
  assert.equal(draft.type, "stdio");
  assert.equal(draft.name, "orvlet-game-tools");
  assert.deepEqual([draft.requiredInputs, draft.secretInputs], [[], []]);
});

test("the bundling script yields one self-contained server.mjs that lists the game tools without node_modules", async () => {
  const out = await temp("orvlet-game-bundle-");
  execFileSync(process.execPath, [join(root, "packages/desktop/scripts/build-game-tools-mcp.mjs")], {
    cwd: root,
    env: { ...process.env, ORVLET_GAME_TOOLS_MCP_OUT: out },
    stdio: "pipe",
  });
  const bundle = await readFile(join(out, "server.mjs"), "utf8");
  assert.ok(bundle.length > 100_000, "the server and its decoders are bundled in");
  const isolated = await temp("orvlet-game-isolated-");
  await mkdir(join(isolated, "game-tools-mcp"));
  await copyFile(join(out, "server.mjs"), join(isolated, "game-tools-mcp", "server.mjs"));
  await writeFile(join(isolated, "package.json"), "{}");
  const client = new Client({ name: "bundle-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(isolated, "game-tools-mcp", "server.mjs")],
    cwd: isolated,
    env: { ...process.env, ORVLET_GAME_TOOLS_ROOT: isolated, ORVLET_GAME_TOOLS_CACHE: join(isolated, "cache") },
  }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "assets_quantise",
      "emulator_breakpoint", "emulator_build_rom", "emulator_continue", "emulator_cycles_per_frame",
      "emulator_read_memory", "emulator_run", "emulator_step", "emulator_symbols", "emulator_view",
      "emulator_watch", "emulator_write_memory",
      "engine_build", "engine_check_level", "engine_describe", "engine_optimise",
      "engine_port_design", "engine_profile", "engine_scaffold", "engine_self_test",
    ]);
  } finally {
    await client.close();
  }
});
