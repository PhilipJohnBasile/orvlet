// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-list-mcp-names.test.ts
// plugins/list reports the MCP server names defined outside plugins with the CLI's own config loader,
// including a project configuration higher up in the repository (specs/plugin-surfaces.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPlugins } from "../src/orvlet-protocol/plugins.ts";

test("nested project configurations from the repository root down are part of the collision set", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-mcp-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const workspace = join(repo, "packages", "app");
  await mkdir(join(home, ".orvlet"), { recursive: true });
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, ".orvlet"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(repo, ".orvlet", "config.json"), JSON.stringify({ mcp: { servers: { "weather.api": { command: "echo" } } } }));
  const context = { deps: { env: { HOME: home, ORVLET_DATA_BASE_DIR: home } }, logger: undefined } as never;
  for (const configScope of [undefined, "user"] as const) {
    const result = await listPlugins(context, {
      workspace: { workspacePath: workspace, workspaceKey: workspace },
      ...(configScope ? { configScope } : {}),
    });
    assert.ok(result.nonPluginMcpServerNames?.includes("weather.api"), `scope ${configScope ?? "default"}`);
  }
});
