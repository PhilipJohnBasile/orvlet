// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/config-layer-merge.test.ts
// Config layers merge per key (specs/headless-cli.md, "Configured tool approvals"): a higher layer
// that sets one key of a section keeps the lower layers' other keys. Before the fix, every section
// merge read the layer it had just assigned, so `orvlet -p` (whose CLI layer always sets
// permission.mode) dropped the user's permission.allowedTools and the MCP tool still asked.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigScope } from "@orvlet/contracts";
import { createConfig } from "../src/config/config-factory.ts";
import { createPrioritizedConfig, mergeConfigs } from "../src/config/config-merger.ts";

test("a CLI layer that sets permission.mode keeps the user's allowedTools and other permission keys", () => {
  const merged = mergeConfigs(
    createPrioritizedConfig(
      { permission: { allowedTools: ["mcp__writer__write_file"], disallowedTools: ["WebFetch"], autoApproveHighRisk: false } },
      ConfigScope.User,
    ),
    createPrioritizedConfig({ permission: { mode: "build" } }, ConfigScope.Cli),
  );
  assert.deepEqual(merged.permission, {
    allowedTools: ["mcp__writer__write_file"],
    disallowedTools: ["WebFetch"],
    autoApproveHighRisk: false,
    mode: "build",
  });
});

test("every merged section keeps lower-layer keys a higher layer does not set", () => {
  const merged = mergeConfigs(
    createPrioritizedConfig(
      {
        network: { timeout: 10 },
        logging: { level: "warn" },
        storage: { dir: "/lower" },
        mcp: { servers: { lower: { type: "stdio", command: "lower" } } },
      } as never,
      ConfigScope.User,
    ),
    createPrioritizedConfig(
      {
        network: { proxy: "http://127.0.0.1:1" },
        logging: { format: "json" },
        storage: {},
        mcp: { servers: { upper: { type: "stdio", command: "upper" } } },
      } as never,
      ConfigScope.Env,
    ),
  ) as Record<string, Record<string, unknown>>;
  assert.deepEqual(merged.network, { timeout: 10, proxy: "http://127.0.0.1:1" });
  assert.deepEqual(merged.logging, { level: "warn", format: "json" });
  assert.deepEqual(merged.storage, { dir: "/lower" });
  assert.deepEqual(Object.keys(merged.mcp!.servers as object).sort(), ["lower", "upper"]);
});

test("a higher layer still wins for the keys it sets, and lists are replaced, not unioned", () => {
  const merged = mergeConfigs(
    createPrioritizedConfig({ permission: { mode: "edit", allowedTools: ["Read"] } }, ConfigScope.User),
    createPrioritizedConfig({ permission: { allowedTools: [] } }, ConfigScope.Cli),
  );
  assert.deepEqual(merged.permission, { mode: "edit", allowedTools: [] });
});

test("createConfig: user config.json allowedTools survive a CLI mode override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-config-layer-"));
  try {
    const userConfigPath = join(dir, "config.json");
    await writeFile(userConfigPath, JSON.stringify({ permission: { allowedTools: ["mcp__writer__write_file"] } }));
    const result = createConfig({
      env: {},
      userConfigPath,
      workingDirectory: dir,
      skipProjectConfig: true,
      cliOverrides: { permission: { mode: "build" } },
    });
    assert.deepEqual(result.config.permission.allowedTools, ["mcp__writer__write_file"]);
    assert.equal(result.config.permission.mode, "build");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
