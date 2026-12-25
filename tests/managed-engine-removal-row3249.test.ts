import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ChildProcess, spawn } from "node:child_process";
import { MANAGED_ENGINE_RECIPES, type ManagedEngineRecord } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager, type ManagedEngineManagerDependencies } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

const recipe = MANAGED_ENGINE_RECIPES[0]!;
const content = "fixture executable; never run";
const logger = { info() {}, warn() {} };
async function fixture(t: test.TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-removal-"));
  const root = await realpath(temporary);
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, recipe.engine);
  await mkdir(engineRoot);
  const modelPath = join(root, "user.gguf");
  await writeFile(modelPath, "user model");
  await writeFile(join(engineRoot, "last-install.log"), "retained log");
  await mkdir(join(engineRoot, "unrecognized-install"));
  const builds = [];
  for (const revision of recipe.revisions.slice(0, 2)) {
    const installPath = join(engineRoot, revision.commit);
    const executablePath = join(installPath, "bin", "llama-server");
    await mkdir(join(installPath, "bin"), { recursive: true });
    await writeFile(executablePath, content);
    await writeFile(join(installPath, "LICENSE"), "fixture license");
    builds.push({ revision: revision.commit, tag: revision.tag, recipeVersion: recipe.recipeVersion, installPath, executablePath, executableSha256: createHash("sha256").update(content).digest("hex"), sourceUrl: recipe.sourceUrl, builtAt: new Date(0).toISOString(), buildDevices: ["Metal"] });
  }
  const record: ManagedEngineRecord = { version: 1, engine: recipe.engine, current: builds[1]!, previous: builds[0]!, modelPath, updatedAt: new Date(0).toISOString() };
  const recordPath = join(engineRoot, "install.json");
  const save = () => writeFile(recordPath, JSON.stringify(record));
  await save();
  const manager = (overrides: Partial<ManagedEngineManagerDependencies> = {}) => createManagedEngineManager({ root, logger, portAnswers: async () => false, ...overrides });
  return { root, engineRoot, record, recordPath, save, manager };
}
const request = { engine: recipe.engine };

test("removes current and previous recognized builds; preserves models, logs, unknown installs and preference record across restart", async (t) => {
  const f = await fixture(t);
  const manager = f.manager();
  await manager.start();
  const status = await manager.remove(request);
  assert.equal(status.engines[0]!.current, undefined);
  assert.equal(status.engines[0]!.operation, undefined);
  assert.equal(status.engines[0]!.modelPath, f.record.modelPath);
  await assert.rejects(readFile(f.record.current!.executablePath), { code: "ENOENT" });
  await assert.rejects(readFile(f.record.previous!.executablePath), { code: "ENOENT" });
  assert.ok((await readdir(f.engineRoot)).includes("unrecognized-install"));
  assert.equal(await readFile(f.record.modelPath!, "utf8"), "user model");
  assert.equal(await readFile(join(f.engineRoot, "last-install.log"), "utf8"), "retained log");
  assert.equal((JSON.parse(await readFile(f.recordPath, "utf8")) as ManagedEngineRecord).current, undefined);
  const restarted = f.manager();
  await restarted.start();
  assert.equal((await restarted.status()).engines[0]!.current, undefined);
  assert.equal((await restarted.remove(request)).engines[0]!.operation, undefined);
});

test("strict request validation and synchronous removal admission reject duplicate remove and install", async (t) => {
  const f = await fixture(t);
  const manager = f.manager();
  await assert.rejects(manager.remove({ ...request, path: f.root }), /Unknown managed engine/u);
  const removing = manager.remove(request);
  await assert.rejects(manager.remove(request), /already being changed/u);
  await assert.rejects(manager.install({ ...request, revision: recipe.revisions[0]!.commit }), /already being changed/u);
  await assert.rejects(manager.startEngine(request), /being changed|Install.*first/u);
  await removing;
});

for (const tamper of ["root-link", "engine-link", "build-link", "bin-link", "file-link", "record-link", "path", "hash", "unknown", "model", "source", "revision", "duplicate", "damaged"] as const) {
  test(`fails closed for ${tamper}, preserving the external sentinel and record`, async (t) => {
    const f = await fixture(t);
    const build = f.record.current!;
    const external = join(f.root, "external");
    await mkdir(external);
    const sentinel = join(external, "sentinel.gguf");
    await writeFile(sentinel, "preserve me");
    let root = f.root;
    if (tamper === "root-link") { root = join(f.root, "alias"); await symlink(f.root, root); }
    if (tamper === "engine-link") { await rm(f.engineRoot, { recursive: true }); await symlink(external, f.engineRoot); await writeFile(join(external, "install.json"), JSON.stringify(f.record)); }
    if (tamper === "build-link") { await rm(build.installPath, { recursive: true }); await symlink(external, build.installPath); }
    if (tamper === "bin-link") { await rm(join(build.installPath, "bin"), { recursive: true }); await symlink(external, join(build.installPath, "bin")); }
    if (tamper === "file-link") { await unlink(build.executablePath); await symlink(sentinel, build.executablePath); }
    if (tamper === "record-link") { await unlink(f.recordPath); await writeFile(join(external, "record"), JSON.stringify(f.record)); await symlink(join(external, "record"), f.recordPath); }
    if (tamper === "path") { f.record.current = { ...build, installPath: external }; await f.save(); }
    if (tamper === "source") { f.record.current = { ...build, sourceUrl: "https://example.invalid/external.git" }; await f.save(); }
    if (tamper === "revision") { f.record.current = { ...build, revision: "f".repeat(40) }; await f.save(); }
    if (tamper === "duplicate") { f.record.previous = { ...build }; await f.save(); }
    if (tamper === "hash") await writeFile(build.executablePath, "tampered");
    if (tamper === "unknown") await writeFile(join(build.installPath, "extra.gguf"), "user model");
    if (tamper === "model") { f.record.modelPath = build.executablePath; await f.save(); }
    if (tamper === "damaged") await writeFile(f.recordPath, "broken record");
    const before = await readFile(f.recordPath, "utf8");
    const manager = f.manager({ root });
    await assert.rejects(manager.remove(request), /refused|changed|could not|unexpected|unrecognized|ambiguously|ENOENT/u);
    assert.equal(await readFile(sentinel, "utf8"), "preserve me");
    assert.equal(await readFile(f.recordPath, "utf8"), before);
  });
}

test("failed deletion persists a recovery receipt; restart blocks execution and an explicit retry tolerates already removed files", async (t) => {
  const f = await fixture(t);
  const unexpected = join(f.record.current!.installPath, "keep.gguf");
  const manager = f.manager({ portAnswers: async () => { await writeFile(unexpected, "user data added after preflight"); return false; } });
  await assert.rejects(manager.remove(request), /unrecognized/u);
  assert.equal((JSON.parse(await readFile(f.recordPath, "utf8")) as ManagedEngineRecord).removalPending, true);
  const restarted = f.manager();
  await restarted.start();
  const state = (await restarted.status()).engines[0]!;
  assert.equal(state.removalPending, true);
  assert.equal(state.startCommand, undefined);
  assert.match(state.message!, /incomplete/u);
  await assert.rejects(restarted.startEngine(request), /incomplete removal/u);
  await assert.rejects(restarted.rollback(request), /Finish/u);
  await assert.rejects(restarted.chooseModel(request), /incomplete removal/u);
  await assert.rejects(restarted.install({ ...request, revision: recipe.revisions[0]!.commit }), /incomplete removal/u);
  await unlink(unexpected);
  await unlink(f.record.current!.executablePath);
  assert.equal((await restarted.remove(request)).engines[0]!.current, undefined);
});

test("unowned occupied port refuses removal without changing builds", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.manager({ portAnswers: async () => true }).remove(request), /port is still in use/u);
  assert.equal(await readFile(f.record.current!.executablePath, "utf8"), content);
});

test("owned process exit is observed before deletion, and an unobserved exit refuses removal", async (t) => {
  for (const exits of [true, false]) {
    const f = await fixture(t);
    let stopped = false;
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdio: [], kill: () => { stopped = true; if (exits) child.emit("exit", 0, null); return true; } });
    const manager = f.manager({
      spawnProcess: (() => child) as typeof spawn,
      stopTimeoutMs: 1,
      ownsListener: async () => true,
      fetchImpl: (async () => new Response("{}")) as typeof fetch,
    });
    await manager.startEngine(request);
    if (exits) {
      await manager.remove(request);
      assert.equal(stopped, true);
      await assert.rejects(readFile(f.record.current!.executablePath), { code: "ENOENT" });
    } else {
      await assert.rejects(manager.remove(request), /did not exit/u);
      assert.equal(stopped, true);
      assert.equal(await readFile(f.record.current!.executablePath, "utf8"), content);
      child.emit("exit", 0, null);
    }
    await manager.dispose();
  }
});

test("ComfyUI removal refuses a cross-engine build record before inspecting data", async (t) => {
  const f = await fixture(t);
  const comfy = MANAGED_ENGINE_RECIPES[1]!;
  const path = join(f.root, comfy.engine);
  await mkdir(path);
  const record = { ...f.record, engine: comfy.engine };
  await writeFile(join(path, "install.json"), JSON.stringify(record));
  await assert.rejects(f.manager().remove({ engine: comfy.engine }), /reviewed Orvlet-owned/u);
});

for (const target of ["record", "license", "executable"] as const) {
  test(`hard-linked ${target} refuses before any removal mutation`, async (t) => {
    const f = await fixture(t);
    const path = target === "record" ? f.recordPath : target === "license"
      ? join(f.record.current!.installPath, "LICENSE") : f.record.current!.executablePath;
    const alias = join(f.root, `external-${target}`);
    await link(path, alias);
    const before = await readFile(f.recordPath, "utf8");
    const bytes = await readFile(alias);
    const manager = f.manager();
    await manager.start();
    await assert.rejects(manager.remove(request), /linked|record/u);
    assert.equal(await readFile(f.recordPath, "utf8"), before);
    assert.deepEqual(await readFile(alias), bytes);
    assert.equal(await readFile(f.record.previous!.executablePath, "utf8"), content);
    assert.equal(await readFile(f.record.current!.executablePath, "utf8"), content);
  });
}
