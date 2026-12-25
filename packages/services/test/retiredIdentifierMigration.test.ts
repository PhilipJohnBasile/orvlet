import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  migrateRetiredIdentifierFiles,
  RETIRED_IDENTIFIER_BACKUP_SUFFIX,
  RETIRED_IDENTIFIER_MIGRATION_MARKER,
} from "../src/data-migration/retiredIdentifierFileMigration.js";
import { rewriteRetiredIdentifiers } from "../src/data-migration/retiredIdentifierRewrite.js";

const quietLogger = { info: () => undefined, warn: () => undefined };

/** Every legacy value each file kind can hold, next to unrelated data that must survive unchanged. */
const FIXTURES = {
  "v2/config.json": {
    input: {
      $schema: "https://example.invalid/config.json",
      provider: {
        custom: {
          name: "Custom",
          zcode: { enabled: true, apiFormat: "openai" },
          models: { "model-a": { name: "A", zcode: { supportsTools: true } } },
        },
        zcode: { name: "A user provider whose id happens to be zcode" },
        both: { orvlet: { enabled: false }, zcode: { enabled: true } },
      },
      unrelated: { zcode: "not an extension slot" },
    },
    expected: {
      $schema: "https://example.invalid/config.json",
      provider: {
        custom: {
          name: "Custom",
          orvlet: { enabled: true, apiFormat: "openai" },
          models: { "model-a": { name: "A", orvlet: { supportsTools: true } } },
        },
        zcode: { name: "A user provider whose id happens to be zcode" },
        both: { orvlet: { enabled: false }, zcode: { enabled: true } },
      },
      unrelated: { zcode: "not an extension slot" },
    },
  },
  "v2/setting.json": {
    input: {
      theme: "zai-light",
      locale: "en-US",
      recentProjects: ["/work/zai-light"],
      enabledPlugins: { "pdf@zcode-plugins-official": true, "own@my-marketplace": false },
    },
    expected: {
      theme: "orvlet-light",
      locale: "en-US",
      recentProjects: ["/work/zai-light"],
      enabledPlugins: { "pdf@orvlet-plugins-official": true, "own@my-marketplace": false },
    },
  },
  "v2/sessions/abc123/task-1.json": {
    input: {
      meta: { provider: "glm", model: "custom/glm-5" },
      toolCalls: [
        { raw: { _meta: { zcode: { toolName: "Agent", agentType: "explore" } } } },
        { error: { data: { zcode: { error: { message: "failed" } } } } },
        { raw: { _meta: { orvlet: { color: "blue" }, zcode: { color: "red" } } } },
      ],
      text: "zcode stays in prose",
    },
    expected: {
      meta: { provider: "orvlet", model: "custom/glm-5" },
      toolCalls: [
        { raw: { _meta: { orvlet: { toolName: "Agent", agentType: "explore" } } } },
        { error: { data: { orvlet: { error: { message: "failed" } } } } },
        { raw: { _meta: { orvlet: { color: "blue" }, zcode: { color: "red" } } } },
      ],
      text: "zcode stays in prose",
    },
  },
  "cli/config.json": {
    input: {
      plugins: {
        enabledPlugins: {
          "browser-use@zcode-plugins-official": true,
          "browser-use@orvlet-plugins-official": false,
        },
        suppressedBuiltins: ["documents@zcode-plugins-official"],
      },
      model: "custom/model",
    },
    expected: {
      plugins: {
        enabledPlugins: {
          "browser-use@zcode-plugins-official": true,
          "browser-use@orvlet-plugins-official": false,
        },
        suppressedBuiltins: ["documents@orvlet-plugins-official"],
      },
      model: "custom/model",
    },
  },
  "cli/plugins/installed_plugins.json": {
    input: {
      version: 1,
      plugins: [
        {
          id: "pdf@zcode-plugins-official",
          name: "pdf",
          marketplace: "zcode-plugins-official",
          installPath: "/data/cli/plugins/cache/zcode-plugins-official/pdf/1.0.0",
        },
      ],
    },
    expected: {
      version: 1,
      plugins: [
        {
          id: "pdf@orvlet-plugins-official",
          name: "pdf",
          marketplace: "orvlet-plugins-official",
          installPath: "/data/cli/plugins/cache/zcode-plugins-official/pdf/1.0.0",
        },
      ],
    },
  },
  "cli/plugins/known_marketplaces.json": {
    input: {
      version: 1,
      marketplaces: [
        { id: "zcode-plugins-official", name: "zcode-plugins-official", pluginCount: 40 },
        { id: "claude-plugins-official", name: "claude-plugins-official", pluginCount: 0 },
      ],
    },
    expected: {
      version: 1,
      marketplaces: [
        { id: "claude-plugins-official", name: "claude-plugins-official", pluginCount: 0 },
      ],
    },
  },
} as const;

async function writeFixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  for (const [path, fixture] of Object.entries(FIXTURES)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${JSON.stringify(fixture.input, null, 2)}\n`);
  }
  return root;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

test("every legacy value is rewritten and everything else is kept", async () => {
  const root = await writeFixtureRoot();
  try {
    const report = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(report.skipped, []);
    assert.deepEqual(report.changed.map((change) => change.path).sort(), Object.keys(FIXTURES).sort());
    for (const [path, fixture] of Object.entries(FIXTURES)) {
      assert.deepEqual(await readJson(join(root, path)), fixture.expected, path);
    }
    const byPath = new Map(report.changed.map((change) => [change.path, change.counts]));
    assert.equal(byPath.get("v2/config.json")?.extensionKeys, 2);
    assert.equal(byPath.get("v2/setting.json")?.themes, 1);
    assert.equal(byPath.get("v2/setting.json")?.pluginIds, 1);
    assert.equal(byPath.get("v2/sessions/abc123/task-1.json")?.metadataKeys, 2);
    assert.equal(byPath.get("v2/sessions/abc123/task-1.json")?.agentProviders, 1);
    assert.equal(byPath.get("cli/config.json")?.pluginIds, 1);
    assert.equal(byPath.get("cli/plugins/installed_plugins.json")?.pluginIds, 2);
    assert.equal(byPath.get("cli/plugins/known_marketplaces.json")?.marketplaceRecords, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("each changed file is backed up once with its original bytes", async () => {
  const root = await writeFixtureRoot();
  try {
    const settingsPath = join(root, "v2/setting.json");
    const original = await readFile(settingsPath, "utf8");
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.equal(await readFile(`${settingsPath}${RETIRED_IDENTIFIER_BACKUP_SUFFIX}`, "utf8"), original);

    // A later legacy value is rewritten again (once the completion marker is removed), but the first
    // backup (the pre-migration original) is kept.
    await writeFile(settingsPath, JSON.stringify({ theme: "zai-dark" }));
    await rm(join(root, RETIRED_IDENTIFIER_MIGRATION_MARKER));
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(await readJson(settingsPath), { theme: "orvlet-dark" });
    assert.equal(await readFile(`${settingsPath}${RETIRED_IDENTIFIER_BACKUP_SUFFIX}`, "utf8"), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a second run is a no-op", async () => {
  const root = await writeFixtureRoot();
  try {
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    const snapshot = new Map<string, string>();
    for (const path of Object.keys(FIXTURES)) {
      snapshot.set(path, await readFile(join(root, path), "utf8"));
    }
    const second = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(second, { changed: [], skipped: [], alreadyCompleted: true });
    // Without the marker the scan runs again and still changes nothing.
    await rm(join(root, RETIRED_IDENTIFIER_MIGRATION_MARKER));
    const third = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(third, { changed: [], skipped: [] });
    for (const [path, content] of snapshot) {
      assert.equal(await readFile(join(root, path), "utf8"), content, path);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("files without legacy values, invalid JSON and lock directories are left untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  try {
    await mkdir(join(root, "v2/sessions/abc.json.lock"), { recursive: true });
    await mkdir(join(root, "cli"), { recursive: true });
    const clean = `{"theme":"orvlet-dark","__proto__":{"kept":true}}`;
    await writeFile(join(root, "v2/setting.json"), clean);
    await writeFile(join(root, "cli/config.json"), "{ not json zcode-plugins-official");
    await writeFile(join(root, "v2/sessions/abc.json.lock/owner-1.json"), `{"provider":"glm"}`);
    const report = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(report.changed, []);
    assert.deepEqual(report.skipped, [{ path: "cli/config.json", reason: "not valid JSON" }]);
    assert.equal(await readFile(join(root, "v2/setting.json"), "utf8"), clean);
    assert.equal(
      await readFile(join(root, "v2/sessions/abc.json.lock/owner-1.json"), "utf8"),
      `{"provider":"glm"}`,
    );
    await assert.rejects(stat(join(root, `v2/setting.json${RETIRED_IDENTIFIER_BACKUP_SUFFIX}`)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rewritten file keeps its permissions and a stored __proto__ key", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  try {
    const path = join(root, "v2/setting.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `{"theme":"zai-dark","__proto__":{"kept":true}}`);
    await chmod(path, 0o600);
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    // Only the changed string is edited; the rest of the text keeps its bytes.
    assert.equal(await readFile(path, "utf8"), `{"theme":"orvlet-dark","__proto__":{"kept":true}}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the pure rewrite never mutates its input", () => {
  const input = { theme: "zai-dark", nested: { enabledPlugins: { "a@zcode-plugins-official": true } } };
  const copy = structuredClone(input);
  const { value } = rewriteRetiredIdentifiers(input, "app-settings");
  assert.deepEqual(input, copy);
  assert.deepEqual(value, {
    theme: "orvlet-dark",
    nested: { enabledPlugins: { "a@orvlet-plugins-official": true } },
  });
});

test("the retired vendor marketplace record is removed, never renamed to the official id", () => {
  const record = {
    id: "zcode-plugins-official",
    name: "zcode-plugins-official",
    pluginCount: 40,
    source: { source: "url", url: "https://vendor.invalid/marketplace.json" },
  };
  const other = { id: "mine", name: "mine", pluginCount: 1, source: { source: "directory", path: "/p" } };
  for (const input of [
    { version: 1, marketplaces: [record, other] },
    { version: 1, marketplaces: { "zcode-plugins-official": record, mine: other } },
  ]) {
    const { value, counts } = rewriteRetiredIdentifiers(input, "known-marketplaces");
    assert.equal(counts.marketplaceRecords, 1);
    assert.equal(counts.pluginIds, 0);
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /plugins-official/);
    assert.match(serialized, /"mine"/);
  }
});

test("a rewrite edits only the changed text: numbers, formatting and escapes keep their bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  try {
    const path = join(root, "v2/sessions/p/task.json");
    await mkdir(dirname(path), { recursive: true });
    const original =
      '{ "id": 12345678901234567890, "ratio": 1.10, "10": "x", "text": "caf\\u00e9",\n' +
      '  "messages": [ {"provider":"glm", "_meta": {"zcode": {"n": 1e400}}} ] }\n';
    await writeFile(path, original);
    const report = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.equal(report.changed.length, 1);
    assert.equal(
      await readFile(path, "utf8"),
      original.replace('"provider":"glm"', '"provider":"orvlet"').replace('"zcode":', '"orvlet":'),
    );
    assert.equal(await readFile(`${path}${RETIRED_IDENTIFIER_BACKUP_SUFFIX}`, "utf8"), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removed marketplace records keep the remaining text unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  try {
    const path = join(root, "cli/plugins/known_marketplaces.json");
    await mkdir(dirname(path), { recursive: true });
    const original =
      '{\n  "version": 1,\n  "marketplaces": [\n    {"id": "mine", "size": 1.50},\n    {"id": "zcode-plugins-official"}\n  ]\n}\n';
    await writeFile(path, original);
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.equal(
      await readFile(path, "utf8"),
      '{\n  "version": 1,\n  "marketplaces": [\n    {"id": "mine", "size": 1.50}\n  ]\n}\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("symbolic links are reported and never replaced by regular files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-"));
  const outside = await mkdtemp(join(tmpdir(), "orvlet-retired-identifiers-target-"));
  try {
    await mkdir(join(root, "v2/sessions/p"), { recursive: true });
    const target = join(outside, "setting.json");
    await writeFile(target, `{"theme":"zai-dark"}`);
    await symlink(target, join(root, "v2/setting.json"));
    const snapshotTarget = join(outside, "task.json");
    await writeFile(snapshotTarget, `{"provider":"glm"}`);
    await symlink(snapshotTarget, join(root, "v2/sessions/p/task.json"));
    const report = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.deepEqual(report.changed, []);
    assert.deepEqual(
      report.skipped.map((skip) => [skip.path, skip.reason]).sort(),
      [
        ["v2/sessions/p/task.json", "symbolic link left unchanged"],
        ["v2/setting.json", "symbolic link left unchanged"],
      ],
    );
    assert.ok((await lstat(join(root, "v2/setting.json"))).isSymbolicLink());
    assert.equal(await readlink(join(root, "v2/setting.json")), target);
    assert.equal(await readFile(target, "utf8"), `{"theme":"zai-dark"}`);
    assert.equal(await readFile(snapshotTarget, "utf8"), `{"provider":"glm"}`);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a completed run leaves a marker and later starts skip the scan", async () => {
  const root = await writeFixtureRoot();
  try {
    await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    const marker = JSON.parse(await readFile(join(root, RETIRED_IDENTIFIER_MIGRATION_MARKER), "utf8"));
    assert.equal(marker.version, 1);
    // A legacy value written afterwards is not scanned for: the marker short-circuits the run.
    const late = join(root, "v2/sessions/abc123/late.json");
    await writeFile(late, `{"provider":"glm"}`);
    const second = await migrateRetiredIdentifierFiles({ dataRootDir: root, logger: quietLogger });
    assert.equal(second.alreadyCompleted, true);
    assert.equal(await readFile(late, "utf8"), `{"provider":"glm"}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
