import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { BufferWriter, BufferReader, serialize, deserialize } from "../../rpc/src/serialization.js";
const original = await import("@orvlet/shared");
const validation = await import("../../shared/src/validationAppSettings.js");
const origin = createRequire(new URL("../package.json", import.meta.url)).resolve("@orvlet/shared");
mock.module(origin, { namedExports: { ...original, ...validation } });
const { createSettingService } = await import("../src/setting/settingService.js");
const { normalizeSettingsPatch } = await import("../src/setting/normalizeSettingsPatch.js");
const { stripManagedKeysFromPatch, loadManagedPolicySettings } = await import("../src/setting/managedPolicy.js");
const { buildOrvletEngineOptions } = await import("../../shared/src/orvlet-engine-options.js");
const fields = ["orvletEngineMemoryLimitBytes", "orvletEngineCacheLimitBytes", "orvletEngineWiredLimitBytes"] as const;
const caps = { orvletEngineMemoryLimitBytes: 268435457, orvletEngineCacheLimitBytes: 1, orvletEngineWiredLimitBytes: 268435459 };
function transport<T>(patch: T): T {
  const writer = new BufferWriter(); serialize(writer, [patch]);
  return deserialize(new BufferReader(writer.buffer))[0];
}

test("actual public RPC preserves null resets; Host normalization preserves own undefined; Main guard receives reset", () => {
  const reset = Object.fromEntries(fields.map(key => [key, null]));
  const received = validation.appSettingsPatchSchema.parse(transport(reset));
  const normalized = normalizeSettingsPatch(received);
  for (const key of fields) {
    assert.equal(received[key], null);
    assert.equal(Object.hasOwn(normalized, key), true);
    assert.equal(normalized[key], undefined);
    assert.equal(Object.hasOwn(validation.appSettingsPatchSchema.parse(structuredClone(received)), key), true);
  }
  assert.equal(Object.hasOwn(transport({ orvletEngineMemoryLimitBytes: undefined }), fields[0]), false);
  assert.equal(transport({ orvletEngineCacheLimitBytes: 0 }).orvletEngineCacheLimitBytes, 0);
  const protectedPatch = stripManagedKeysFromPatch(received, [fields[0]]);
  assert.equal(Object.hasOwn(protectedPatch, fields[0]), false);
  assert.equal(protectedPatch.orvletEngineCacheLimitBytes, null);
  assert.equal(validation.appSettingsPatchSchema.safeParse({ memoryEnabled: null }).success, false);
});

test("ordinary atomic Settings persistence clears each serialized cap only, preserves unrelated/exact values and rejects malformed mutation", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1186-settings-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  const dir = join(home, ".orvlet", "v2"); await mkdir(dir, { recursive: true });
  const file = join(dir, "setting.json");
  const unrelated = { recentProjects: ["/owned/synthetic"], futureOwnedSetting: { count: 7 }, closeToTrayOnWindowsMigrationInitialized: true, messageStreamShowReasoningMigrationInitialized: true };
  try {
    const service = createSettingService();
    for (const key of fields) {
      await writeFile(file, JSON.stringify({ ...unrelated, ...caps }));
      await service.update(validation.appSettingsPatchSchema.parse(transport({ [key]: null })));
      const actual = await service.get(); const disk = JSON.parse(await readFile(file, "utf8"));
      assert.equal(actual[key], undefined); assert.equal(Object.hasOwn(disk, key), false);
      for (const other of fields.filter(x => x !== key)) assert.equal(actual[other], caps[other]);
      assert.deepEqual(disk.futureOwnedSetting, unrelated.futureOwnedSetting);
      assert.deepEqual(disk.recentProjects, unrelated.recentProjects);
      const options = buildOrvletEngineOptions(actual, home, home);
      const wire = { orvletEngineMemoryLimitBytes: "memoryLimitBytes", orvletEngineCacheLimitBytes: "cacheLimitBytes", orvletEngineWiredLimitBytes: "wiredLimitBytes" }[key];
      assert.equal(Object.hasOwn(options, wire), false);
      const before = await readFile(file, "utf8");
      await assert.rejects(service.update(transport({ orvletEngineCacheLimitBytes: -1 })));
      assert.equal(await readFile(file, "utf8"), before);
    }
  } finally {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
  }
});


test("actual Main source admission sees explicit resets; managed caps cannot be reset through the public route", async () => {
  const source = await readFile(new URL("../../desktop/src/main/index.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  let condition: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isIfStatement(node) && node.thenStatement.getText(parsed).includes("orvletEngine?.reconfigure()") && node.expression.getText(parsed).includes("orvletEngineMemoryLimitBytes")) condition = node.expression.getText(parsed);
    ts.forEachChild(node, visit);
  }
  visit(parsed); assert.ok(condition);
  const admits = new Function("patch", `return (${condition});`);
  assert.equal(admits({}), false);
  for (const key of fields) assert.equal(admits(validation.appSettingsPatchSchema.parse(transport({ [key]: null }))), true);
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1186-managed-"));
  const policy = join(home, "managed-policy.json");
  const file = join(home, ".orvlet", "v2", "setting.json");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(file, JSON.stringify(caps));
  await writeFile(policy, JSON.stringify({ orvletEngineMemoryLimitBytes: caps.orvletEngineMemoryLimitBytes }));
  const priorHome = process.env.ORVLET_DESKTOP_HOME_DIR, priorPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home; process.env.ORVLET_MANAGED_POLICY_FILE = policy;
  try {
    const service = createSettingService();
    await service.update(validation.appSettingsPatchSchema.parse(transport({ orvletEngineMemoryLimitBytes: null })));
    assert.equal((await service.get()).orvletEngineMemoryLimitBytes, caps.orvletEngineMemoryLimitBytes);
    assert.equal(JSON.parse(await readFile(file, "utf8")).orvletEngineMemoryLimitBytes, caps.orvletEngineMemoryLimitBytes);
    await writeFile(policy, JSON.stringify({ orvletEngineMemoryLimitBytes: null }));
    assert.deepEqual((await loadManagedPolicySettings(policy)).policy, {});
  } finally {
    if (priorHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR; else process.env.ORVLET_DESKTOP_HOME_DIR = priorHome;
    if (priorPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE; else process.env.ORVLET_MANAGED_POLICY_FILE = priorPolicy;
  }
});
