// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/client-protocol-config-plugins-rows1925-1939.test.ts
// specs/client-protocol-extensions.md: effective config read and atomic config writes (row 1925) and
// plugin reload in a running session (row 1939), against the real ACP server, runtime and config
// factory with a scripted model.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";
import { code, errorData, newSession, startAgent } from "./client-protocol-helpers.ts";
import { ClientConfigApi } from "../src/acp/client-protocol/config-api.ts";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { FakeAcpClient } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

const userConfig = () => join(home.home, ".orvlet", "cli", "config.json");

test("config read reports the layered effective values with their origin and the active requirements", { timeout: 120_000 }, async () => {
  await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
  await writeFile(userConfig(), JSON.stringify({ features: { compact: false }, logging: { level: "warn" } }));
  const agent = await startAgent(home);
  try {
    const read = await agent.client.call("_orvlet/config/read", { cwd: home.workspace });
    assert.equal(read.error, undefined, JSON.stringify(read.error));
    const result = read.result as {
      version: string;
      userConfigPath: string;
      entries: Array<{ key: string; value: string; sources: Array<{ scope: string; path?: string }> }>;
      files: Array<{ scope: string; status: string; path: string }>;
      requirements: { active: boolean };
    };
    assert.equal(result.userConfigPath, userConfig());
    const compact = result.entries.find((entry) => entry.key === "features.compact");
    assert.ok(compact, JSON.stringify(result.entries.map((entry) => entry.key)));
    assert.equal(compact.value, "false");
    assert.equal(compact.sources.at(-1)?.scope, "user", "the value's origin is the user config file");
    assert.equal(compact.sources.at(-1)?.path, userConfig());
    const untouched = result.entries.find((entry) => entry.key === "features.rewind");
    assert.ok(untouched && untouched.sources.every((source) => source.scope !== "user"), "an untouched value comes from the defaults");
    assert.ok(result.files.some((file) => file.scope === "user" && file.status === "loaded"));
    assert.equal(result.requirements.active, false);
    assert.match(result.version, /^[0-9a-f]{32}$/u);
    const prefixed = await agent.client.call("_orvlet/config/read", { cwd: home.workspace, keyPrefix: "logging" });
    const keys = (prefixed.result as { entries: Array<{ key: string }> }).entries.map((entry) => entry.key);
    assert.ok(keys.length > 0 && keys.every((key) => key.startsWith("logging")), JSON.stringify(keys));
    assert.equal(code(await agent.client.call("_orvlet/config/read", { cwd: "relative" })), -32602);
  } finally {
    await agent.stop();
  }
});

test("config writes are atomic: valid edits land together, one invalid edit rejects the batch", { timeout: 120_000 }, async () => {
  await writeFile(userConfig(), JSON.stringify({ features: { compact: false }, ui: { theme: "dark" }, $schema: "x" }, null, 2));
  const agent = await startAgent(home);
  try {
    const before = JSON.parse(await readFile(userConfig(), "utf8"));
    const read = await agent.client.call("_orvlet/config/read", { cwd: home.workspace });
    const version = (read.result as { version: string }).version;

    // A batch with one invalid edit: nothing is written.
    const invalid = await agent.client.call("_orvlet/config/write", {
      cwd: home.workspace,
      edits: [
        { keyPath: "features.rewind", value: false },
        { keyPath: "features.compact", value: "not a boolean" },
      ],
    });
    assert.equal(code(invalid), -32602);
    assert.deepEqual(errorData(invalid), { reason: "invalid_edit", editIndex: 1, keyPath: "features.compact" });
    assert.deepEqual(JSON.parse(await readFile(userConfig(), "utf8")), before, "the file is unchanged");
    const unknownKey = await agent.client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features.hyperdrive", value: true }] });
    assert.equal(errorData(unknownKey)?.reason, "invalid_edit");
    const unknownTop = await agent.client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "secrets.token", value: "x" }] });
    assert.equal(errorData(unknownTop)?.reason, "invalid_edit");
    const badPath = await agent.client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features..compact", value: true }] });
    assert.equal(code(badPath), -32602);
    const stale = await agent.client.call("_orvlet/config/write", { cwd: home.workspace, expectedVersion: "0".repeat(32), edits: [{ keyPath: "features.compact", value: true }] });
    assert.equal(errorData(stale)?.reason, "version_conflict");

    // Several valid edits at once.
    const written = await agent.client.call("_orvlet/config/write", {
      cwd: home.workspace,
      expectedVersion: version,
      edits: [
        { keyPath: "features.compact", value: true },
        { keyPath: "features.rewind", value: false },
        { keyPath: "logging.level", value: "debug" },
      ],
    });
    assert.equal(written.error, undefined, JSON.stringify(written.error));
    const result = written.result as { written: string[]; appliedLive: string[]; appliesToNewSessions: string[]; version: string };
    assert.deepEqual(result.written, ["features.compact", "features.rewind", "logging.level"]);
    assert.deepEqual(result.appliedLive, ["features.compact", "features.rewind"]);
    assert.deepEqual(result.appliesToNewSessions, ["logging.level"]);
    assert.notEqual(result.version, version);
    const after = JSON.parse(await readFile(userConfig(), "utf8"));
    assert.deepEqual(after, { ...before, features: { compact: true, rewind: false }, logging: { level: "debug" } }, "other keys and unknown file keys are preserved");
    assert.ok(agent.client.notifications.some((message) => message.method === "_orvlet/config/changed"));
    // The read now shows the new values with the user file as origin.
    const reread = await agent.client.call("_orvlet/config/read", { cwd: home.workspace, keyPrefix: "features.rewind" });
    assert.equal((reread.result as { entries: Array<{ value: string }> }).entries[0]!.value, "false");
    // upsert merges into an object; null removes a key.
    await agent.client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features", value: { memory: false }, mergeStrategy: "upsert" }] });
    const merged = JSON.parse(await readFile(userConfig(), "utf8"));
    assert.deepEqual(merged.features, { compact: true, rewind: false, memory: false });
    await agent.client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features.memory", value: null }] });
    assert.deepEqual(JSON.parse(await readFile(userConfig(), "utf8")).features, { compact: true, rewind: false });
  } finally {
    await agent.stop();
  }
});

test("a write reaches open sessions in the same folder without a restart, through the runtime's own setters", { timeout: 60_000 }, () => {
  const applied: Array<{ session: string; patch: unknown }> = [];
  const api = new ClientConfigApi({
    env: { ...home.env },
    notify: () => undefined,
    openSessions: () => [
      { id: "in-folder", cwd: home.workspace, applyConfig: (patch) => applied.push({ session: "in-folder", patch }) },
      { id: "elsewhere", cwd: join(home.home, "other"), applyConfig: (patch) => applied.push({ session: "elsewhere", patch }) },
    ],
  });
  return api
    .write({ cwd: home.workspace, edits: [{ keyPath: "features.compact", value: false }, { keyPath: "features.rewind", value: true }] })
    .then((result) => {
      assert.deepEqual(result.appliedLive, ["features.compact", "features.rewind"]);
      assert.deepEqual(applied, [{ session: "in-folder", patch: { compactEnabled: false, rewindEnabled: true } }]);
    });
});

test("an edit that managed requirements forbid is rejected and the requirements are reported", { timeout: 120_000 }, async () => {
  const managed = await createAcpHome(model.port);
  try {
    const requirementsFile = join(managed.home, "managed-requirements.json");
    await writeFile(requirementsFile, JSON.stringify({ version: 1, allowedPermissionModes: ["build", "edit"], allowedSandboxModes: ["read-only"] }));
    managed.env.ORVLET_MANAGED_REQUIREMENTS_FILE = requirementsFile;
    const agent = await startAgent(managed);
    try {
      const read = await agent.client.call("_orvlet/config/read", { cwd: managed.workspace });
      const requirements = (read.result as { requirements: Record<string, unknown> }).requirements;
      assert.equal(requirements.active, true);
      assert.deepEqual(requirements.allowedPermissionModes, ["build", "edit"]);
      assert.deepEqual(requirements.allowedSandboxModes, ["read-only"]);
      const forbidden = await agent.client.call("_orvlet/config/write", { cwd: managed.workspace, edits: [{ keyPath: "permission.mode", value: "yolo" }] });
      assert.equal(errorData(forbidden)?.reason, "managed_requirement");
      const allowed = await agent.client.call("_orvlet/config/write", { cwd: managed.workspace, edits: [{ keyPath: "permission.mode", value: "edit" }] });
      assert.equal(allowed.error, undefined, JSON.stringify(allowed.error));
    } finally {
      await agent.stop();
    }
  } finally {
    await managed.cleanup();
  }
});

async function makePlugin(root: string, name: string, files: Record<string, string>) {
  const dir = join(root, name);
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0", description: `The ${name} plugin` }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

test("a running session reloads plugins, adds a plugin folder, keeps its mode and history, and can hold a cache-invalidating reload", { timeout: 240_000 }, async () => {
  const pluginRoot = join(home.home, "plugins-under-test");
  const extra = await makePlugin(pluginRoot, "reload-demo", {
    "commands/reload-hello.md": "---\ndescription: Says hello from the reload demo\n---\nSay hello to $ARGUMENTS.\n",
    "agents/reload-helper.md": "---\nname: reload-helper\ndescription: A helper agent from the reload demo\n---\nYou help.\n",
  });
  const agent = await startAgent(home, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
    model.script.push({ text: ["Hello before reload."] });
    const prompted = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Remember the word banana" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));

    // Nothing from the extra folder is known yet.
    const noFolder = await agent.client.call("_orvlet/plugins/reload", { sessionId });
    assert.equal(noFolder.error, undefined, JSON.stringify(noFolder.error));
    const before = noFolder.result as { status: string; commands: Array<{ name: string }> };
    assert.equal(before.status, "reloaded");
    assert.equal(before.commands.some((command) => command.name.includes("reload-hello")), false);

    // A cache-warm session holds the reload when asked to, and changes nothing.
    const held = await agent.client.call("_orvlet/plugins/reload", { sessionId, extraPluginDirs: [extra], holdIfCacheWarm: true });
    assert.equal(held.error, undefined, JSON.stringify(held.error));
    const holdResult = held.result as { status: string; reloadId: string; reason: string };
    assert.equal(holdResult.status, "held");
    assert.equal(holdResult.reason, "prompt_cache");
    const stillOld = await agent.client.call("_orvlet/plugins/reload", { sessionId });
    assert.equal((stillOld.result as { commands: Array<{ name: string }> }).commands.some((command) => command.name.includes("reload-hello")), false, "the held reload was not applied");
    // A newer hold replaces the earlier one: the user decides on the latest request only.
    const heldAgain = await agent.client.call("_orvlet/plugins/reload", { sessionId, extraPluginDirs: [extra], holdIfCacheWarm: true });
    const heldId = (heldAgain.result as { reloadId: string }).reloadId;
    const wrongId = await agent.client.call("_orvlet/plugins/reload_confirm", { sessionId, reloadId: "nope", apply: true });
    assert.equal(errorData(wrongId)?.reason, "unknown_reload");
    const applied = await agent.client.call("_orvlet/plugins/reload_confirm", { sessionId, reloadId: heldId, apply: true });
    assert.equal(applied.error, undefined, JSON.stringify(applied.error));
    const result = applied.result as {
      status: string;
      plugins: Array<{ id: string; name: string; enabled: boolean }>;
      extraPluginDirs: Array<{ path: string; loaded: boolean }>;
      commands: Array<{ plugin: string; name: string }>;
      agents: Array<{ plugin: string; name: string }>;
      mcpServers: unknown[];
    };
    assert.equal(result.status, "reloaded");
    assert.ok(result.plugins.some((plugin) => plugin.name === "reload-demo" && plugin.enabled), JSON.stringify(result.plugins.map((plugin) => plugin.name)));
    assert.deepEqual(result.extraPluginDirs, [{ path: extra, loaded: true }]);
    assert.ok(result.commands.some((command) => command.name.includes("reload-hello")), JSON.stringify(result.commands));
    assert.ok(result.agents.some((entry) => entry.name.includes("reload-helper")), JSON.stringify(result.agents));
    assert.ok(Array.isArray(result.mcpServers));

    // The same stored session: history intact, mode kept, folder kept by a later plain reload.
    const turns = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    assert.equal((turns.result as { turns: unknown[] }).turns.length, 1);
    const written = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(home.workspace, "after-reload.txt"), content: "ok" });
    assert.equal(written.error, undefined, "the Edit mode survived the reload");
    const plain = await agent.client.call("_orvlet/plugins/reload", { sessionId });
    assert.ok((plain.result as { commands: Array<{ name: string }> }).commands.some((command) => command.name.includes("reload-hello")), "an earlier extra folder is kept");
    model.script.push({ text: ["Banana, as you said."] });
    await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "What word did I say?" }] });
    assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes("banana"), "the reloaded session still has its conversation");

    // Discarding a held reload changes nothing; bad folders and busy sessions are refused.
    const heldThird = await agent.client.call("_orvlet/plugins/reload", { sessionId, holdIfCacheWarm: true });
    const discarded = await agent.client.call("_orvlet/plugins/reload_confirm", { sessionId, reloadId: (heldThird.result as { reloadId: string }).reloadId, apply: false });
    assert.deepEqual(discarded.result, { status: "discarded" });
    assert.equal(errorData(await agent.client.call("_orvlet/plugins/reload", { sessionId, extraPluginDirs: [join(pluginRoot, "missing")] }))?.reason, "bad_plugin_folder");
    assert.equal(code(await agent.client.call("_orvlet/plugins/reload", { sessionId, extraPluginDirs: ["relative/dir"] })), -32602);
    assert.equal(code(await agent.client.call("_orvlet/plugins/reload", { sessionId: "sess_none" })), -32002);
    // A fresh session never inherits another session's extra folders.
    const other = await newSession(agent, home.workspace);
    const otherReload = await agent.client.call("_orvlet/plugins/reload", { sessionId: other });
    assert.equal((otherReload.result as { commands: Array<{ name: string }> }).commands.some((command) => command.name.includes("reload-hello")), false);
    // The extra folder was never written to a configuration file.
    assert.equal((await readFile(userConfig(), "utf8").catch(() => "")).includes("reload-demo"), false);
  } finally {
    await agent.stop();
  }
});

test("the real runtime of an open session follows a config write without a restart", { timeout: 120_000 }, async () => {
  const apps: Array<Awaited<ReturnType<typeof createOrvletApp>>> = [];
  const client = new FakeAcpClient();
  const server = runOrvletAcpAgent({
    env: { ...home.env },
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
    createApp: async (options) => {
      const app = await createOrvletApp(options);
      apps.push(app);
      return app;
    },
  });
  try {
    assert.equal((await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).error, undefined);
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    assert.equal(apps.length, 1);
    const runtimeConfig = () =>
      (apps[0]!.runtime as unknown as { config: { compact?: { enabled?: boolean }; rewindEnabled?: boolean; modelAnomalyGuard?: { toolCallWarningThreshold?: number } } }).config;
    await writeFile(userConfig(), JSON.stringify({ features: { compact: true, rewind: true } }));
    const before = await client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features.compact", value: true }, { keyPath: "features.rewind", value: true }] });
    assert.equal(before.error, undefined, JSON.stringify(before.error));
    assert.notEqual(runtimeConfig().compact?.enabled, false);
    assert.notEqual(runtimeConfig().rewindEnabled, false);

    const written = await client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features.compact", value: false }, { keyPath: "features.rewind", value: false }] });
    assert.deepEqual((written.result as { appliedLive: string[] }).appliedLive, ["features.compact", "features.rewind"]);
    assert.equal(runtimeConfig().compact?.enabled, false, "automatic compaction is off in the running session");
    assert.equal(runtimeConfig().rewindEnabled, false, "rewind is off in the running session");
    // The session still answers a turn after the change.
    model.script.push({ text: ["Still here."] });
    const prompted = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "ping" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    // A whole settings object reaches the session too (the guard is read at every tool batch).
    const guard = await client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "modelAnomalyGuard", value: { toolCallWarningThreshold: 7 } }] });
    assert.deepEqual((guard.result as { appliedLive: string[] }).appliedLive, ["modelAnomalyGuard"]);
    assert.equal(runtimeConfig().modelAnomalyGuard?.toolCallWarningThreshold, 7);
    // Turning a key back on reaches the session the same way.
    await client.call("_orvlet/config/write", { cwd: home.workspace, edits: [{ keyPath: "features.compact", value: true }] });
    assert.equal(runtimeConfig().compact?.enabled, true, "turned back on live");
  } finally {
    client.input.end();
    await server;
  }
});
