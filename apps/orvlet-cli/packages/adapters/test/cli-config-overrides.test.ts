import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseCliConfigOverrides } from "../src/config/cli-config-overrides.ts";
import { createConfig } from "../src/config/config-factory.ts";

test("explicit JSON assignments, repeated fields, dynamic maps and feature shorthand use existing types", () => {
  assert.equal(parseCliConfigOverrides({}), undefined);
  const patch = parseCliConfigOverrides({
    assignments: [
      "network.timeout=10",
      "network.timeout=20",
      'logging.level="warn"',
      'logging.format="json"',
      "skills.includeInstructions=false",
      'permission.allowedTools=["Read"]',
      'plugins.options={"plugin.with.dots@local":{"secret":"not printed"}}',
      'mcp.servers={"local":{"type":"stdio","command":"fixture","args":["a b"],"enabled":false}}',
      'skill={"/absolute/path.md":{"enable":false}}',
    ],
    enable: ["memory"],
    disable: ["mcp", "subagent", "skill"],
  });
  assert.equal(patch?.network?.timeout, 20);
  assert.equal(patch?.logging?.level, "warn");
  assert.equal(patch?.logging?.format, "json");
  assert.equal(patch?.skills?.includeInstructions, false);
  assert.deepEqual(patch?.permission?.allowedTools, ["Read"]);
  assert.equal(patch?.plugins?.options?.["plugin.with.dots@local"]?.secret, "not printed");
  assert.deepEqual(patch?.features, { memory: true, mcp: false, subagent: false, skill: false });
  assert.equal(patch?.skillOverrides?.["/absolute/path.md"]?.enable, false);
});

test("unknown and malformed fields never silently disappear or reveal input values", () => {
  for (const assignment of [
    'bogus="PRIVATE"',
    'network.typo="PRIVATE"',
    'network.timeout="PRIVATE"',
    "network.timeout=1e999",
    'mcp.servers={"a":{"type":"stdio","command":"PRIVATE","bogus":1}}',
    'mcp.servers={"a":{"type":"stdio","command":"PRIVATE","startup_timeout_sec":2}}',
    'hooks={"events":{"SessionStart":[{"hooks":[{"type":"process","command":"PRIVATE","typo":true}]}]}}',
    'skills.typo={"enable":false}',
    'skills.includeInstructions="false"',
    'logging.format="PRIVATE"',
    'skill={"x":{"typo":"PRIVATE"}}',
    "plugins.options=PRIVATE",
    "permission.allowedTools=[1]",
    '$schema="PRIVATE"',
  ]) {
    assert.throws(
      () => parseCliConfigOverrides({ assignments: [assignment] }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /PRIVATE/u);
        return true;
      },
    );
  }
});

test("compact and rewind switches parse to their feature keys", () => {
  assert.deepEqual(parseCliConfigOverrides({ disable: ["compact", "rewind"] })?.features, {
    compact: false,
    rewind: false,
  });
  assert.equal(parseCliConfigOverrides({ assignments: ["features.rewind=true"] })?.features?.rewind, true);
});

test("collisions, unknown features, prototype keys and bounded inputs refuse", () => {
  for (const input of [
    { assignments: ['network={"timeout":1}', "network.timeout=2"] },
    { assignments: ["network.timeout=2", 'network={"timeout":1}'] },
    { assignments: ["features.mcp=false"], enable: ["mcp"] },
    { enable: ["memory"], disable: ["memory"] },
    { enable: ["telemetry"] },
    { assignments: ['permission.mode="auto"'] },
    { assignments: ["__proto__.polluted=true"] },
    { assignments: ['plugins.options={"x":{"constructor":true}}'] },
    { assignments: Array(65).fill("features.mcp=false") },
    { assignments: [`plugins.dirs=["${"x".repeat(65_536)}"]`] },
    { assignments: ["network..timeout=2"] },
  ])
    assert.throws(() => parseCliConfigOverrides(input));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("real ConfigFactory merges sections per key, keeps list replacement, provenance and source bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-run-config-"));
  const user = join(directory, "config.json");
  try {
    await writeFile(
      user,
      JSON.stringify({
        network: { timeout: 100, noProxy: "private" },
        permission: { allowedTools: ["Read", "Bash"] },
        plugins: { dirs: ["one"] },
      }),
    );
    const before = await readFile(user);
    const result = createConfig({
      userConfigPath: user,
      env: {},
      cliOverrides: parseCliConfigOverrides({
        assignments: [
          "network.timeout=20",
          'permission.allowedTools=["Read"]',
          'plugins.dirs=["two"]',
        ],
      }),
    });
    assert.equal(result.config.network.timeout, 20);
    assert.equal(
      result.config.network.noProxy,
      "private",
      "a CLI key keeps the lower layer's sibling keys (specs/cli-run-overrides.md)",
    );
    assert.deepEqual(result.config.permission.allowedTools, ["Read"]);
    assert.deepEqual(
      result.config.plugins.dirs,
      ["one", "two"],
      "existing additive array behavior",
    );
    assert.equal(
      result.provenance?.entries.find((entry) => entry.key === "network.timeout")?.sources[0]
        ?.scope,
      "cli",
    );
    assert.deepEqual(await readFile(user), before);
    assert.equal(createConfig({ userConfigPath: user, env: {} }).config.network.timeout, 100);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
