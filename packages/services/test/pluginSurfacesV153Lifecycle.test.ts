// Run with: pnpm exec tsx --test packages/services/test/pluginSurfacesV153Lifecycle.test.ts
// The Host service can be reconstructed when its window restarts; plugin-owned storage survives.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPluginManagementService } from "../src/plugins/pluginManagementService.js";

test("plugin storage survives reconstruction of the owning Host service", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-surface-host-restart-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspacePath = join(root, "workspace");
  const pluginRoot = join(root, "plugin");
  const storageRoot = join(root, "orvlet-data", "plugin-storage", "v1");
  await Promise.all([mkdir(workspacePath), mkdir(join(pluginRoot, "panels"), { recursive: true })]);
  await writeFile(join(pluginRoot, "panels", "counter.html"), "<title>Counter</title>");

  const plugins = [
    {
      id: "counter@fixture",
      name: "Counter",
      rootPath: pluginRoot,
      enabled: true,
      packageStatus: "installed",
      mcpServerNames: [],
    },
  ];
  const createHostService = () =>
    createPluginManagementService({
      orvletAgentService: {
        listPlugins: async () => ({ plugins, nonPluginMcpServerNames: [] }),
      } as never,
      pluginStorageRootDir: () => storageRoot,
      userMcpServerNames: async () => [],
    });

  const surface = { kind: "panel" as const, id: "counter" };
  const params = {
    workspacePath,
    pluginId: "counter@fixture",
    surface,
    request: { op: "set" as const, key: "count", value: 1 },
  };
  assert.deepEqual(await createHostService().pluginStorage!(params), { ok: true });

  // A new Local Host service instance reads the value from the same private per-plugin store.
  const restartedHost = createHostService();
  assert.deepEqual(
    await restartedHost.pluginStorage!({
      workspacePath,
      pluginId: "counter@fixture",
      surface,
      request: { op: "get", key: "count" },
    }),
    { found: true, value: 1 },
  );
});
