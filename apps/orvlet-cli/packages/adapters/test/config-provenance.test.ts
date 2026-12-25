import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigScope, DefaultRuntimeConfig, configProvenanceReportSchema } from "@orvlet/contracts";
import { createConfig } from "../src/config/config-factory.ts";
import { createConfigPort } from "../src/config/index.ts";
import { createConfigProvenance } from "../src/config/config-provenance.ts";
import {
  createPrioritizedConfig,
  mergeConfigs,
  mergeConfigsObserved,
} from "../src/config/config-merger.ts";

const quiet = {
  createLogger() {
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return logger;
      },
    };
    return logger;
  },
} as never;
const dir = await mkdtemp(join(tmpdir(), "orvlet-provenance-"));
test.after(() => rm(dir, { recursive: true, force: true }));
async function file(name: string, data: unknown) {
  const path = join(dir, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(data));
  return path;
}
const entry = (result: ReturnType<typeof createConfig>, key: string) => {
  const found = result.provenance!.entries.find((item) => item.key === key);
  assert.ok(found, key);
  return found;
};

test("real user/project/env/CLI sources preserve same-value assignments and lower sibling reset", async () => {
  const user = await file("layers/user.json", {
    permission: { mode: "yolo", allowedTools: ["secret-tool"] },
    logging: { format: "json", level: "debug" },
  });
  const project = await file("layers/project.json", {
    permission: { disallowedTools: ["project-tool"] },
    logging: { format: "json" },
  });
  const before = await Promise.all([readFile(user), readFile(project)]);
  const result = createConfig({
    userConfigPath: user,
    projectConfigPath: project,
    env: { ORVLET_HTTP_TIMEOUT: "77", ORVLET_TIMEOUT: "88", UNUSED_SECRET: "sentinel" },
    cliOverrides: { features: { compact: true } },
    loggerFactory: quiet,
  });
  // A project layer merges `permission` and `logging` key by key and only adds denied tools
  // (specs/project-config-trust.md), so the user's sibling values stay.
  assert.equal(result.config.permission.mode, "yolo");
  assert.deepEqual(result.config.permission.disallowedTools, ["project-tool"]);
  assert.deepEqual(result.config.permission.allowedTools, ["secret-tool"]);
  assert.equal(entry(result, "permission.mode").sources[0]?.path, user);
  assert.equal(
    entry(result, "logging.format").sources[0]?.path,
    project,
    "same-value explicit assignment has higher source",
  );
  assert.equal(result.config.logging.level, "debug");
  assert.equal(entry(result, "network.timeout").value, "88");
  assert.equal(entry(result, "network.timeout").sources[0]?.label, "Environment: ORVLET_TIMEOUT");
  assert.equal(entry(result, "features.compact").sources[0]?.scope, "cli");
  assert.equal(entry(result, "network.httpProxy").state, "unset");
  assert.deepEqual(await Promise.all([readFile(user), readFile(project)]), before);
});

test("merge observation leaves results identical; additive contributors and custom values stay bounded/redacted", () => {
  const layers = [
    createPrioritizedConfig(DefaultRuntimeConfig, ConfigScope.System),
    createPrioritizedConfig(
      {
        plugins: { dirs: ["private-a"], options: { demo: { arbitrary: "SECRET", count: 123 } } },
        hooks: {
          enabled: true,
          events: { SessionStart: [{ hooks: [{ type: "command", command: "secret-hook" }] }] },
        },
      } as never,
      ConfigScope.User,
      "/user.json",
    ),
    createPrioritizedConfig(
      {
        plugins: { dirs: ["private-b"] },
        hooks: {
          enabled: false,
          events: { SessionStart: [{ hooks: [{ type: "command", command: "ignored-hook" }] }] },
        },
      } as never,
      ConfigScope.Project,
      "/project.json",
    ),
  ];
  const collector = createConfigProvenance({});
  const merged = mergeConfigsObserved(layers, collector.observe);
  assert.deepEqual(merged, mergeConfigs(...layers));
  const report = collector.finish({
    config: createConfigPort(merged).getAll(),
    mcpOrigins: {},
    files: [],
    diagnostics: [],
  });
  const dirs = report.entries.find((item) => item.key === "plugins.dirs")!;
  assert.equal(dirs.operation, "merged");
  assert.deepEqual(
    dirs.sources.map((source) => source.scope),
    ["system", "user", "project"],
  );
  const hook = report.entries.find((item) => item.key === "hooks.events.SessionStart")!;
  assert.deepEqual(
    hook.sources.map((source) => source.scope),
    ["user"],
  );
  assert.equal(
    report.entries.find((item) => item.key === "hooks.enabled")?.sources[0]?.scope,
    "user",
  );
  assert.doesNotMatch(
    JSON.stringify(report),
    /SECRET|secret-hook|ignored-hook|private-a|private-b|123/,
  );
  assert.ok(
    report.entries
      .filter((item) => item.key.startsWith("plugins.options."))
      .every((item) => item.redacted),
  );
});

test("named MCP server precedence reports actual winning file and redacts exact argv/env/URL", async () => {
  const user = await file("mcp/user.json", {
    mcp: {
      servers: {
        same: {
          type: "stdio",
          command: "private-executable",
          args: ["SECRET-ARG"],
          env: { TOKEN: "SECRET-TOKEN" },
        },
      },
    },
  });
  const project = await file("mcp/project.json", {
    mcp: {
      servers: {
        same: { type: "http", url: "https://secret.invalid" },
        other: { type: "stdio", command: "other" },
      },
    },
  });
  const result = createConfig({
    userConfigPath: user,
    projectConfigPath: project,
    env: {},
    loggerFactory: quiet,
  });
  assert.equal(entry(result, "mcp.servers.same.command").sources[0]?.path, user);
  assert.equal(entry(result, "mcp.servers.other.command").sources[0]?.path, project);
  assert.equal(result.config.mcp.servers.same?.type, "stdio");
  assert.doesNotMatch(
    JSON.stringify(result.provenance),
    /SECRET|secret\.invalid|private-executable/,
  );
});

test("project .agents fallback reports its own path without activating a server", async () => {
  const workspace = join(dir, "fallback");
  const path = await file("fallback/.agents/mcp.json", {
    mcpServers: { fallback: { command: "must-not-run", enabled: false } },
  });
  const result = createConfig({
    skipUserConfig: true,
    workingDirectory: workspace,
    env: {},
    loggerFactory: quiet,
  });
  assert.equal(entry(result, "mcp.servers.fallback.command").sources[0]?.path, path);
  assert.equal(result.config.mcp.servers.fallback?.enabled, false);
  assert.equal(result.provenance!.files.find((item) => item.path === path)?.status, "loaded");
  assert.equal(result.provenance!.files.find((item) => item.scope === "user")?.status, "skipped");
});

test("failed/missing config paths and diagnostics contain no parse excerpts", async () => {
  const broken = join(dir, "broken.json");
  await writeFile(broken, '{"secret":"DO-NOT-PRINT",bad');
  const missing = join(dir, "absent.json");
  const result = createConfig({
    userConfigPath: broken,
    projectConfigPath: missing,
    env: {},
    loggerFactory: quiet,
  });
  assert.equal(result.provenance!.files.find((item) => item.path === broken)?.status, "failed");
  assert.equal(result.provenance!.files.find((item) => item.path === missing)?.status, "missing");
  assert.ok(result.provenance!.diagnostics.some((item) => item.code === "config_file_invalid"));
  assert.doesNotMatch(JSON.stringify(result.provenance), /DO-NOT-PRINT|Unexpected token/);
});

test("reports are schema validated, bounded and cannot leak unknown values or terminal controls", () => {
  const collector = createConfigProvenance({});
  const custom = Object.fromEntries(
    Array.from({ length: 6000 }, (_, i) => [`custom${i}`, `SECRET-${i}`]),
  );
  const config = {
    ...DefaultRuntimeConfig,
    plugins: { ...DefaultRuntimeConfig.plugins, options: { custom } },
  };
  const layer = createPrioritizedConfig(config, ConfigScope.Cli, "\x1b]0;title\x07");
  collector.observe(layer, config, config);
  const report = collector.finish({
    config,
    mcpOrigins: {},
    files: Array.from({ length: 100 }, () => ({
      path: "p".repeat(2048),
      scope: "user",
      status: "loaded",
    })),
    diagnostics: [],
  });
  assert.equal(report.truncated, true);
  assert.ok(report.entries.length <= 1000);
  assert.ok(JSON.stringify(report).length < 65_000);
  assert.doesNotMatch(JSON.stringify(report), /SECRET-|\\u001b|\\u0007/);
  assert.equal(configProvenanceReportSchema.safeParse(report).success, true);
});

test("both environment alias insertion orders match the actual resolver's last assignment", () => {
  for (const env of [
    {
      ORVLET_HTTP_TIMEOUT: "71",
      ORVLET_TIMEOUT: "72",
      ORVLET_SESSION_DB_PATH: "/first",
      ORVLET_SESSION_DB: "/last",
    },
    {
      ORVLET_TIMEOUT: "72",
      ORVLET_HTTP_TIMEOUT: "71",
      ORVLET_SESSION_DB: "/last",
      ORVLET_SESSION_DB_PATH: "/first",
    },
  ]) {
    const result = createConfig({ skipUserConfig: true, env, loggerFactory: quiet });
    const timeoutName = Object.keys(env)
      .filter((key) => key.endsWith("TIMEOUT"))
      .at(-1)!;
    const databaseName = Object.keys(env)
      .filter((key) => key.includes("SESSION_DB"))
      .at(-1)!;
    assert.equal(result.config.network.timeout, Number(env[timeoutName as keyof typeof env]));
    assert.equal(entry(result, "network.timeout").sources[0]?.label, `Environment: ${timeoutName}`);
    assert.equal(result.config.storage.sessionDbPath, env[databaseName as keyof typeof env]);
    assert.equal(
      entry(result, "storage.sessionDbPath").sources[0]?.label,
      `Environment: ${databaseName}`,
    );
  }
});

test("ancestor project files retain actual discovery order and withheld hooks stay diagnostic", async () => {
  await mkdir(join(dir, "tree", ".git"), { recursive: true });
  const ancestor = await file("tree/.orvlet/config.json", {
    logging: { format: "json" },
    plugins: { dirs: ["ancestor"] },
  });
  const child = await file("tree/child/.orvlet/config.json", {
    logging: { format: "text" },
    plugins: { dirs: ["child"] },
    hooks: { enabled: true, events: {} },
  });
  const result = createConfig({
    skipUserConfig: true,
    workingDirectory: join(dir, "tree", "child"),
    env: {},
    loggerFactory: quiet,
  });
  assert.equal(entry(result, "logging.format").sources[0]?.path, child);
  assert.deepEqual(result.sources.project.paths, [ancestor, child]);
  // Plugin folders are user-only (specs/project-config-trust.md): no project source, one warning.
  assert.ok(
    !entry(result, "plugins.dirs").sources.some((source) => source.scope === "project"),
  );
  assert.ok(
    result.provenance!.diagnostics.some(
      (item) => item.code === "config_project_keys_ignored" && item.key === "plugins.dirs",
    ),
  );
  assert.ok(
    result.provenance!.diagnostics.some(
      (item) => item.code === "config_project_hooks_pending_trust" && item.path === child,
    ),
  );
  assert.ok(!entry(result, "hooks.enabled").sources.some((source) => source.path === child));
});
