import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultRuntimeConfig } from "@orvlet/contracts";
import { createConfig } from "../src/config/config-factory.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-restricted-config-"));
test.after(() => rm(root, { recursive: true, force: true }));

const loggerWarnings: unknown[] = [];
const quietLoggerFactory = {
  createLogger() {
    const logger = {
      debug() {},
      info() {},
      warn(message: unknown, fields?: unknown) {
        loggerWarnings.push({ message, fields });
      },
      error() {},
      child() {
        return logger;
      },
    };
    return logger;
  },
} as never;

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

test("skipping user and project settings avoids parsing them and preserves explicit CLI overrides", async () => {
  const workspace = join(root, "restricted-workspace");
  const userConfigPath = join(root, "user-config.json");
  const projectConfigPath = join(root, "project-config.json");
  const userMcpPath = join(root, ".agents", "mcp.json");
  const projectMcpPath = join(workspace, ".agents", "mcp.json");
  await mkdir(workspace, { recursive: true });
  await writeJson(userConfigPath, {
    permission: { mode: "yolo", allowedTools: ["Bash", "Write"] },
    logging: { level: "debug" },
    features: { mcp: true },
  });
  await writeJson(projectConfigPath, {
    logging: { format: "json" },
    hooks: { enabled: true },
    plugins: { dirs: [join(root, "project-plugins")] },
  });
  await writeJson(userMcpPath, {
    mcpServers: { userServer: { command: "node", args: ["user-server.mjs"] } },
  });
  await writeJson(projectMcpPath, {
    mcpServers: { projectServer: { command: "node", args: ["project-server.mjs"] } },
  });

  loggerWarnings.length = 0;
  const result = createConfig({
    env: {},
    userConfigPath,
    projectConfigPath,
    workingDirectory: workspace,
    skipUserConfig: true,
    skipProjectConfig: true,
    cliOverrides: { features: { compact: true } },
    loggerFactory: quietLoggerFactory,
  });

  assert.equal(result.config.permission.mode, DefaultRuntimeConfig.permission.mode);
  assert.deepEqual(result.config.permission.allowedTools, DefaultRuntimeConfig.permission.allowedTools);
  assert.equal(result.config.logging.level, DefaultRuntimeConfig.logging.level);
  assert.equal(result.config.logging.format, DefaultRuntimeConfig.logging.format);
  assert.equal(result.config.features.mcp, DefaultRuntimeConfig.features.mcp);
  assert.equal(result.config.hooks.enabled, DefaultRuntimeConfig.hooks.enabled);
  assert.deepEqual(result.config.plugins.dirs, DefaultRuntimeConfig.plugins.dirs);
  assert.equal(result.config.features.compact, true, "explicit CLI overrides remain active");
  assert.equal(result.config.mcp.servers?.userServer, undefined);
  assert.equal(result.config.mcp.servers?.projectServer, undefined);

  assert.equal(result.sources.user.loaded, false);
  assert.equal(result.sources.user.path, userConfigPath);
  assert.equal(result.sources.project.loaded, false);
  assert.deepEqual(result.sources.project.paths, []);
  assert.deepEqual(result.sources.project.diagnostics, []);
  assert.equal(result.sources.project.workspaceHookSnapshot, undefined);
  assert.equal(loggerWarnings.length, 0, "skipped files were not parsed and diagnosed");
  assert.equal(
    result.provenance?.files.find((file) => file.path === userConfigPath)?.status,
    "skipped",
  );
  assert.equal(
    result.provenance?.files.find((file) => file.path === projectConfigPath)?.status,
    "skipped",
  );

  await writeFile(userConfigPath, "{ malformed user settings");
  await writeFile(projectConfigPath, "{ malformed project settings");
  await writeFile(userMcpPath, "{ malformed user MCP config");
  await writeFile(projectMcpPath, "{ malformed project MCP config");
  loggerWarnings.length = 0;
  const malformed = createConfig({
    env: {},
    userConfigPath,
    projectConfigPath,
    workingDirectory: workspace,
    skipUserConfig: true,
    skipProjectConfig: true,
    loggerFactory: quietLoggerFactory,
  });
  assert.deepEqual(malformed.sources.user.diagnostics, []);
  assert.deepEqual(malformed.sources.project.diagnostics, []);
  assert.equal(loggerWarnings.length, 0, "malformed skipped files produce no diagnostics");
});

test("normal configuration still loads user and project settings when skipping is absent", async () => {
  const workspace = join(root, "normal-workspace");
  const userConfigPath = join(root, "normal-user-config.json");
  const projectConfigPath = join(root, "normal-project-config.json");
  await mkdir(workspace, { recursive: true });
  await writeJson(userConfigPath, { features: { compact: true } });
  await writeJson(projectConfigPath, { logging: { format: "json" } });

  const result = createConfig({
    env: {},
    userConfigPath,
    projectConfigPath,
    workingDirectory: workspace,
    loggerFactory: quietLoggerFactory,
  });

  assert.equal(result.config.features.compact, true);
  assert.equal(result.config.logging.format, "json");
  assert.equal(result.sources.user.loaded, true);
  assert.equal(result.sources.project.loaded, true);
  assert.ok(result.sources.project.paths.includes(projectConfigPath));
});
