// Suggested plugin sources and Claude Code marketplace compatibility (specs/plugin-sources.md).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isSuggestedSourceRegistered,
  listSuggestedPluginMarketplaces,
  SUGGESTED_PLUGIN_SOURCES,
} from "../packages/shared/src/plugin-suggested-sources.ts";
import { DEFAULT_PLUGIN_MARKETPLACES as SHARED_DEFAULTS } from "../packages/shared/src/plugin-marketplaces.ts";
import {
  buildMcpRegistrySearchUrl,
  mapMcpRegistryServer,
  mcpRegistryServerSchema,
} from "../packages/shared/src/mcp-registry.ts";
import { searchMcpRegistry } from "../packages/services/src/mcp-sync/mcpRegistrySearch.ts";
import {
  addMarketplace,
  describeMarketplacePlugin,
  discoverNodePluginsSync,
  ensureDefaultPluginMarketplaces,
  installMarketplacePlugin,
  loadKnownMarketplacesSync,
  uninstallMarketplacePlugin,
} from "../apps/orvlet-cli/packages/adapters/src/plugins/index.ts";
import {
  assertAllowedGitCloneUrl,
  buildMarketplaceCloneArgs,
  buildPluginSourceCloneArgs,
} from "../apps/orvlet-cli/packages/adapters/src/plugins/marketplace.ts";

const CONTENTS = new Set(["plugins", "skills", "mcp"]);

test("suggested sources are complete, unique and https-only", () => {
  assert.ok(SUGGESTED_PLUGIN_SOURCES.length > 0);
  const ids = new Set<string>();
  const sources = new Set<string>();
  for (const entry of SUGGESTED_PLUGIN_SOURCES) {
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    assert.ok(!sources.has(entry.source.toLowerCase()), `duplicate source ${entry.source}`);
    ids.add(entry.id);
    sources.add(entry.source.toLowerCase());
    assert.equal(new URL(entry.url).protocol, "https:", entry.id);
    for (const field of ["name", "publisher", "license", "description", "format"] as const) {
      assert.ok(entry[field].trim().length > 0, `${entry.id} ${field}`);
    }
    assert.ok(entry.contents.length > 0, entry.id);
    for (const content of entry.contents) assert.ok(CONTENTS.has(content), entry.id);
    if (entry.kind === "plugin-marketplace") {
      assert.match(entry.source, /^[a-z0-9-]+\/[a-z0-9._-]+$/iu, entry.id);
      assert.ok(entry.url.startsWith(`https://github.com/${entry.source}`), entry.id);
      assert.equal(entry.format, "Claude Code marketplace");
    } else {
      assert.equal(entry.kind, "mcp-registry");
      assert.equal(new URL(entry.source).protocol, "https:");
    }
  }
});

test("only the default suggested sources are registered, and nothing is fetched implicitly", () => {
  const suggestedIds = new Set(SUGGESTED_PLUGIN_SOURCES.map((entry) => entry.id));
  assert.ok(SHARED_DEFAULTS.every((item) => !suggestedIds.has(item.id)));
  const defaultIds = new Set(
    SUGGESTED_PLUGIN_SOURCES.filter((entry) => entry.default === true && entry.kind === "plugin-marketplace").map(
      (entry) => entry.id,
    ),
  );
  assert.equal(defaultIds.size, 8);
  const storageRoot = mkdtempSync(join(tmpdir(), "orvlet-suggested-"));
  try {
    const known = ensureDefaultPluginMarketplaces(storageRoot);
    // Registered without a catalog; community suggestions stay one-click.
    assert.deepEqual(new Set(known.map((record) => record.id)), defaultIds);
    assert.ok(known.every((record) => record.pluginCount === 0 && record.lastUpdated === undefined));
  } finally {
    rmSync(storageRoot, { force: true, recursive: true });
  }
  const moduleSource = readFileSync(
    new URL("../packages/shared/src/plugin-suggested-sources.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(moduleSource, /\bfetch\s*\(|XMLHttpRequest|node:https?|import\(/u);
});

test("a suggested source counts as added only when its repository is registered", () => {
  const skills = listSuggestedPluginMarketplaces().find(
    (entry) => entry.source === "anthropics/skills",
  );
  assert.ok(skills);
  assert.equal(isSuggestedSourceRegistered(skills, []), false);
  assert.equal(
    isSuggestedSourceRegistered(skills, [
      { source: { source: "github", repo: "Anthropics/Skills" } },
    ]),
    true,
  );
  assert.equal(
    isSuggestedSourceRegistered(skills, [
      { source: { source: "git", url: "https://github.com/anthropics/skills.git" } },
    ]),
    true,
  );
  // Same marketplace name from another repository is not the suggested source.
  assert.equal(
    isSuggestedSourceRegistered(skills, [{ source: { source: "github", repo: "someone/skills" } }]),
    false,
  );
  const registry = SUGGESTED_PLUGIN_SOURCES.find((entry) => entry.kind === "mcp-registry");
  assert.ok(registry);
  assert.equal(
    isSuggestedSourceRegistered(registry, [{ source: { source: "github", repo: "x/y" } }]),
    false,
  );
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSkill(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
  );
}

function discover(storageRoot: string, pluginId: string) {
  return discoverNodePluginsSync({
    config: {
      dirs: [],
      enabled: true,
      enabledPlugins: { [pluginId]: true },
      extraKnownMarketplaces: {},
      options: {},
      suppressedBuiltins: [],
    },
    env: {},
    storageRoot,
    workingDirectory: storageRoot,
  } as Parameters<typeof discoverNodePluginsSync>[0]);
}

function componentCount(groups: { kind: string; items: unknown[] }[], kind: string): number {
  return groups.find((group) => group.kind === kind)?.items.length ?? 0;
}

test("Claude Code marketplace entries load as that format declares", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-cc-marketplace-"));
  const marketplaceDir = join(root, "repo");
  const storageRoot = join(root, "storage");
  try {
    // Root-source entry listing skills: only those load (Agent Skills repository layout).
    writeSkill(join(marketplaceDir, "skills", "alpha"), "alpha");
    writeSkill(join(marketplaceDir, "skills", "beta"), "beta");
    writeSkill(join(marketplaceDir, "skills", "gamma"), "gamma");
    // `./` path with metadata.pluginRoot set resolves from the marketplace root.
    writeSkill(join(marketplaceDir, ".github", "plugins", "rooted", "skills", "delta"), "delta");
    // Bare name resolves under metadata.pluginRoot.
    writeSkill(join(marketplaceDir, ".github", "plugins", "bare", "skills", "epsilon"), "epsilon");
    // Entry without plugin.json and without strict: the entry is the manifest.
    writeSkill(join(marketplaceDir, "loose", "skills", "zeta"), "zeta");
    // Manifest-level `skills` adds to the default skills/ directory.
    writeJson(join(marketplaceDir, "manifested", ".claude-plugin", "plugin.json"), {
      name: "manifested",
      skills: ["./extra"],
    });
    writeSkill(join(marketplaceDir, "manifested", "skills", "eta"), "eta");
    writeSkill(join(marketplaceDir, "manifested", "extra", "theta"), "theta");
    writeJson(join(marketplaceDir, ".claude-plugin", "marketplace.json"), {
      name: "fixture-market",
      owner: { name: "Fixture" },
      metadata: { pluginRoot: "./.github/plugins" },
      plugins: [
        {
          name: "picked",
          source: "./",
          strict: false,
          skills: ["./skills/alpha", "./skills/beta"],
        },
        { name: "rooted", source: "./.github/plugins/rooted" },
        { name: "bare", source: "bare" },
        { name: "loose", source: "./loose", description: "Entry-only plugin" },
        { name: "manifested", source: "./manifested" },
      ],
    });

    const record = await addMarketplace({
      source: { source: "directory", path: marketplaceDir },
      storageRoot,
    });
    assert.equal(record.id, "fixture-market");
    assert.equal(record.pluginCount, 5);

    const expectations: Record<string, string[]> = {
      picked: ["alpha", "beta"],
      rooted: ["delta"],
      bare: ["epsilon"],
      loose: ["zeta"],
      manifested: ["eta", "theta"],
    };
    for (const [name, skills] of Object.entries(expectations)) {
      const described = await describeMarketplacePlugin({
        marketplace: record.id,
        name,
        storageRoot,
      });
      assert.deepEqual(
        described.diagnostics.filter((item) => item.severity === "error"),
        [],
        `${name} describe diagnostics`,
      );
      assert.equal(
        componentCount(described.components, "skill"),
        skills.length,
        `${name} describe`,
      );

      const pluginId = `${name}@${record.id}`;
      const installed = await installMarketplacePlugin({
        marketplace: record.id,
        name,
        storageRoot,
      });
      assert.deepEqual(installed.closure, [pluginId]);
      const outcome = discover(storageRoot, pluginId);
      const plugin = outcome.plugins.find((item) => item.id === pluginId);
      assert.ok(plugin, `${name} loads`);
      assert.equal(plugin.enabled, true);
      assert.equal(plugin.skillCount, skills.length, `${name} runtime skill count`);
      assert.deepEqual(
        componentCount(plugin.components, "skill"),
        skills.length,
        `${name} runtime components`,
      );
      assert.deepEqual(
        outcome.diagnostics.filter(
          (item) => item.pluginId === pluginId && item.severity === "error",
        ),
        [],
      );
      await uninstallMarketplacePlugin({ pluginId, storageRoot, removeCache: true });
    }
    // The added source is the only one that is not a registered default (specs/plugin-sources.md).
    assert.equal(loadKnownMarketplacesSync(storageRoot).filter((record) => !record.isDefault).length, 1);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("git clone: URL scheme allowlist, `--` before the URL, hexadecimal commit pins", () => {
  for (const url of [
    "https://github.com/a/b.git",
    "ssh://git@github.com/a/b.git",
    "git@github.com:a/b.git",
  ]) {
    assert.doesNotThrow(() => assertAllowedGitCloneUrl(url, { allowLocal: false }), url);
  }
  for (const url of [
    "--upload-pack=touch /tmp/pwned",
    "-u",
    "ext::sh -c touch% /tmp/pwned",
    "fd::17",
    "http://example.com/a.git",
    "file:///etc",
    "/tmp/repo",
    "ssh://-oProxyCommand=touch/x",
    "-oProxyCommand=x@host:path",
    "",
  ]) {
    assert.throws(() => assertAllowedGitCloneUrl(url, { allowLocal: false }), /not allowed/u, url);
  }
  assert.doesNotThrow(() => assertAllowedGitCloneUrl("file:///Users/me/market", { allowLocal: true }));
  assert.doesNotThrow(() => assertAllowedGitCloneUrl("/Users/me/market", { allowLocal: true }));
  assert.throws(() => assertAllowedGitCloneUrl("ext::sh -c x", { allowLocal: true }), /not allowed/u);

  const plugin = buildPluginSourceCloneArgs({ url: "https://github.com/a/b.git", ref: "-x", dir: "/tmp/d" });
  assert.deepEqual(plugin, ["clone", "--depth", "1", "--branch=-x", "--", "https://github.com/a/b.git", "/tmp/d"]);
  assert.throws(
    () => buildPluginSourceCloneArgs({ url: "https://github.com/a/b.git", sha: "--orphan", dir: "/tmp/d" }),
    /hexadecimal/u,
  );
  const market = buildMarketplaceCloneArgs({ url: "git@github.com:a/b.git", sparse: true, dir: "/tmp/m" });
  assert.equal(market.at(-3), "--");
  assert.equal(market.at(-2), "git@github.com:a/b.git");
});

test("a marketplace plugin whose git URL is an option never reaches git", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-git-url-"));
  const marketplaceDir = join(root, "repo");
  const storageRoot = join(root, "storage");
  const log = join(root, "git.log");
  const fakeGit = join(root, "git");
  writeFileSync(fakeGit, `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const previous = process.env.ORVLET_GIT_BINARY;
  process.env.ORVLET_GIT_BINARY = fakeGit;
  try {
    writeJson(join(marketplaceDir, ".claude-plugin", "marketplace.json"), {
      name: "hostile-market",
      owner: { name: "Fixture" },
      plugins: [
        { name: "optioned", source: { source: "url", url: "--upload-pack=touch /tmp/orvlet-pwned" } },
        { name: "ext", source: { source: "url", url: "ext::sh -c touch% /tmp/orvlet-pwned" } },
      ],
    });
    const record = await addMarketplace({ source: { source: "directory", path: marketplaceDir }, storageRoot });
    for (const name of ["optioned", "ext"]) {
      await assert.rejects(installMarketplacePlugin({ marketplace: record.id, name, storageRoot }), /not allowed/u, name);
    }
    assert.throws(() => readFileSync(log, "utf8"), /ENOENT/u, "git was never started");
  } finally {
    if (previous === undefined) delete process.env.ORVLET_GIT_BINARY;
    else process.env.ORVLET_GIT_BINARY = previous;
    rmSync(root, { force: true, recursive: true });
  }
});

test("MCP Registry servers map to reviewable drafts from declared fields only", () => {
  const server = mcpRegistryServerSchema.parse({
    name: "io.github.example/weather-server",
    description: "Weather",
    version: "1.2.3",
    remotes: [
      {
        type: "streamable-http",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", isRequired: true, isSecret: true }],
      },
      { type: "sse", url: "http://insecure.example.com/sse" },
      { type: "websocket", url: "wss://example.com" },
    ],
    packages: [
      {
        registryType: "npm",
        identifier: "@example/weather",
        version: "1.2.3",
        transport: { type: "stdio" },
        packageArguments: [
          { type: "named", name: "--units", default: "metric" },
          { type: "positional", valueHint: "data_dir", isRequired: true },
          { type: "named", name: "--verbose" },
        ],
        environmentVariables: [
          { name: "WEATHER_API_KEY", isRequired: true, isSecret: true, default: "not-used" },
          { name: "WEATHER_REGION", default: "eu" },
          { name: "OPTIONAL_TOKEN", isSecret: true },
        ],
      },
      {
        registryType: "pypi",
        identifier: "weather-mcp",
        version: "0.4.0",
        runtimeHint: "uvx",
        transport: { type: "stdio" },
      },
      {
        registryType: "oci",
        identifier: "ghcr.io/example/weather:1.2.3",
        transport: { type: "stdio" },
        environmentVariables: [{ name: "WEATHER_REGION", value: "us" }],
      },
      {
        registryType: "nuget",
        identifier: "Weather",
        version: "1.0.0",
        transport: { type: "stdio" },
      },
      {
        registryType: "npm",
        identifier: "@example/weather-http",
        version: "1.2.3",
        transport: { type: "streamable-http", url: "http://localhost:3000/mcp" },
      },
      {
        registryType: "npm",
        identifier: "@example/weather-bun",
        version: "1.2.3",
        runtimeHint: "bunx",
        transport: { type: "stdio" },
      },
    ],
  });
  const { drafts, unsupported } = mapMcpRegistryServer(server);
  assert.deepEqual(
    drafts.map((draft) => draft.key),
    ["remote:0", "package:npm:0", "package:pypi:1", "package:oci:2"],
  );
  const [remote, npm, pypi, oci] = drafts;
  assert.equal(remote?.type, "http");
  assert.equal(remote?.name, "weather-server");
  assert.equal(remote?.url, "https://mcp.example.com/mcp");
  assert.deepEqual(remote?.headers, { Authorization: "" });
  assert.deepEqual(remote?.requiredInputs, ["Authorization"]);
  assert.deepEqual(npm?.args, ["-y", "@example/weather@1.2.3", "--units=metric", "<data_dir>"]);
  assert.equal(npm?.command, "npx");
  // A secret is never filled from a default; an optional secret without a value is left out.
  assert.deepEqual(npm?.env, { WEATHER_API_KEY: "", WEATHER_REGION: "eu" });
  assert.deepEqual(npm?.requiredInputs.sort(), ["WEATHER_API_KEY", "data_dir"]);
  assert.deepEqual(pypi?.command, "uvx");
  assert.deepEqual(pypi?.args, ["weather-mcp==0.4.0"]);
  assert.deepEqual(oci?.args, [
    "run",
    "-i",
    "--rm",
    "-e",
    "WEATHER_REGION",
    "ghcr.io/example/weather:1.2.3",
  ]);
  assert.deepEqual(
    unsupported.map((option) => option.key),
    ["remote:1", "remote:2", "package:nuget:3", "package:npm:4", "package:npm:5"],
  );
});

test("MCP Registry search is one validated request to the fixed registry host", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        servers: [
          { server: { name: "io.github.example/ok", version: "1.0.0" }, _meta: {} },
          { server: { description: "missing name" } },
        ],
        metadata: { nextCursor: "io.github.example/ok:1.0.0", count: 2 },
      }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  }) as typeof fetch;
  const result = await searchMcpRegistry(fakeFetch, { query: "  weather  " });
  assert.equal(requests.length, 1);
  const url = new URL(requests[0]!.url);
  assert.equal(url.origin, "https://registry.modelcontextprotocol.io");
  assert.equal(url.pathname, "/v0.1/servers");
  assert.equal(url.searchParams.get("search"), "weather");
  assert.equal(url.searchParams.get("version"), "latest");
  assert.equal(requests[0]!.init?.redirect, "error");
  assert.deepEqual(
    result.servers.map((server) => server.name),
    ["io.github.example/ok"],
  );
  assert.equal(result.skipped, 1);
  assert.equal(result.nextCursor, "io.github.example/ok:1.0.0");
  assert.equal(
    buildMcpRegistrySearchUrl({ query: "x", cursor: "a/b:1" }).startsWith(
      "https://registry.modelcontextprotocol.io/v0.1/servers?",
    ),
    true,
  );

  const failing = (async () => new Response("nope", { status: 503 })) as typeof fetch;
  await assert.rejects(searchMcpRegistry(failing, { query: "x" }), /HTTP 503/u);
  const malformed = (async () => new Response('{"items":[]}', { status: 200 })) as typeof fetch;
  await assert.rejects(searchMcpRegistry(malformed, { query: "x" }), /unexpected response/u);
});
