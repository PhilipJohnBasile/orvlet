import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { managedEngineRecipe, managedEngineCompatibility } from "../packages/shared/src/managed-engine-installs.ts";
import { omlxFixture } from "./fixtures/managed-omlx-fixture.row3249.ts";
const command = { engine: "omlx" };
async function fixture(t: TestContext) {
  const f = await omlxFixture(); const m = f.manager();
  t.after(async () => { await m.dispose(); await rm(f.directory, { recursive: true, force: true }); });
  return { ...f, m, request: (index = 0) => ({ engine: "omlx", revision: f.recipe.revisions[index]!.commit }) };
}

test("oMLX preview uses reviewed final pins, explicit dependencies, platform and license states", async (t) => {
  const recipe = managedEngineRecipe("omlx");
  assert.equal(managedEngineCompatibility(recipe, "darwin", "arm64", "23.6.0").state, "unsupported");
  assert.equal(recipe.license?.id, "Apache-2.0");
  assert.equal(managedEngineCompatibility(recipe, "linux", "arm64").state, "unsupported");
  assert.equal(recipe.revisions[1]?.commit, "9de79bc39a01c1f3fec1e849903aaf0dd5478d7a");
  const f = await fixture(t); const preview = await f.m.preview(f.request());
  assert.equal(preview.steps.filter((s) => s.network).length, 2);
  assert.ok(preview.steps.some((s) => s.argv.includes("--copies")));
  assert.match(preview.notes.join(" "), /unqualified/);
  assert.equal((await f.m.status()).engines[0]?.current, undefined);
  const unsupported = f.manager({ recipes: [{ ...f.recipe, platforms: ["none"] }] }); t.after(() => unsupported.dispose());
  await assert.rejects(unsupported.install(f.request()), /No reviewed/);
});

test("local source lifecycle seals Python tree, isolates runtime, updates, rolls back and preserves retained data", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const first = await f.record(); assert.match(first.current.treeSha256, /^[a-f0-9]{64}$/);
  await f.m.startEngine(command);
  const env = JSON.parse(await readFile(join(f.root, "omlx", "home", "environment.json"), "utf8"));
  assert.equal(env.HF_HUB_OFFLINE, "1"); assert.equal(env.HF_HOME, join(f.root, "omlx", "hf"));
  assert.equal(env.OMLX_BASE_PATH, join(f.root, "omlx", "data")); assert.equal(env.PIP_EXTRA_INDEX_URL, undefined);
  await writeFile(join(f.root, "omlx", "models", "sentinel"), "preserve");
  await f.m.stopEngine(command); await f.m.install(f.request(1));
  assert.equal((await f.record()).previous.revision, f.request().revision);
  await f.m.rollback(command); assert.equal((await f.record()).current.revision, f.request().revision);
  await f.m.startEngine(command); await f.m.remove(command);
  assert.equal((await f.record()).current, undefined);
  assert.equal(await readFile(join(f.root, "omlx", "models", "sentinel"), "utf8"), "preserve");
  assert.ok((await readdir(join(f.root, "omlx", "licenses"))).length >= 2);
});

test("unknown tree content, modified packages and unsafe retained startup settings refuse without deletion", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const build = (await f.record()).current;
  const extra = join(build.installPath, "user-data"); await writeFile(extra, "preserve");
  await assert.rejects(f.m.startEngine(command), /unrecognized/); await assert.rejects(f.m.remove(command), /unrecognized/);
  assert.equal(await readFile(extra, "utf8"), "preserve"); await unlink(extra);
  await f.m.startEngine(command); await f.m.stopEngine(command);
  const settings = join(f.root, "omlx", "data", "settings.json");
  const value = JSON.parse(await readFile(settings, "utf8")); value.server.distributed_inference_enabled = true;
  await writeFile(settings, JSON.stringify(value)); await assert.rejects(f.m.startEngine(command));
  assert.equal(JSON.parse(await readFile(settings, "utf8")).server.distributed_inference_enabled, true);
  value.server.distributed_inference_enabled = false; await writeFile(settings, JSON.stringify(value));
  const queue = join(f.root, "omlx", "data", "hf_download_tasks.json"); await writeFile(queue, '[{"status":"pending"}]');
  await assert.rejects(f.m.startEngine(command), /resume network/); await unlink(queue);
  await writeFile(join(build.installPath, "src", "LICENSE"), "modified");
  await assert.rejects(f.m.remove(command), /changed/);
});

for (const interruption of [0, 1]) test(`recorded marker interruption ${interruption}: restart and explicit recovery`, async (t) => {
  const f = await fixture(t);
  if (interruption) await f.m.install(f.request());
  const broken = f.manager({ removeIncompleteMarker: async () => { throw new Error("injected post-record failure"); } });
  await assert.rejects(broken.install(f.request(interruption)), /recorded.*finalization/); await broken.dispose();
  const marker = join((await f.record()).current.installPath, ".orvlet-incomplete");
  await f.m.start(); assert.match((await f.m.status()).engines[0]?.message ?? "", /finalization pending/);
  assert.equal(await readFile(marker, "utf8"), f.request(interruption).revision + "\n");
  await f.m.startEngine(command); await assert.rejects(readFile(marker)); await f.m.stopEngine(command);
  await f.m.remove(command);
});

test("unclaimed revisions and linked paths are preserved; failed update leaves accepted build", async (t) => {
  const f = await fixture(t); const path = join(f.root, "omlx", f.request().revision);
  await mkdir(path, { recursive: true }); await writeFile(join(path, ".orvlet-incomplete"), "unclaimed");
  await f.m.start(); assert.match((await f.m.install(f.request())).engines[0]!.current!.installPath, /--[0-9a-f-]+$/u);
  assert.equal(await readFile(join(path, ".orvlet-incomplete"), "utf8"), "unclaimed");
  await f.m.install(f.request(1)); const before = await f.record();
  await symlink(f.source, join(f.root, "omlx", "data")); await assert.rejects(f.m.startEngine(command), /linked/);
  assert.deepEqual(await f.record(), before);
});

test("same-version oMLX foreign listener after precheck cannot qualify the owned process", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "omlx", "home"), { recursive: true });
  await writeFile(join(f.root, "omlx", "home", "delay-listen"), "");
  let requests = 0;
  const foreign = createServer((_req, res) => { requests++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ status: "healthy", version: "0.7.2" })); });
  t.after(() => new Promise<void>((resolve) => foreign.close(() => resolve())));
  const m = f.manager({ readyTimeoutMs: 300, pollIntervalMs: 20, portAnswers: async (_host, port) => {
    if (!foreign.listening) await new Promise<void>((resolve) => foreign.listen(port, "127.0.0.1", resolve));
    return false;
  } }); t.after(() => m.dispose());
  await m.install(f.request()); await assert.rejects(m.startEngine(command), /listener/);
  assert.equal(foreign.listening, true); assert.equal(requests, 0);
});

test("offline and failed update keep the current build and allow explicit retry", async (t) => {
  const f = await fixture(t); await f.m.install(f.request()); const before = await f.record();
  const offline = f.manager({ isOffline: () => true }); t.after(() => offline.dispose());
  await assert.rejects(offline.install(f.request(1)), /offline/);
  await writeFile(join(f.tools, "fail"), ""); await assert.rejects(f.m.install(f.request(1)), /failed/);
  assert.deepEqual(await f.record(), before); await unlink(join(f.tools, "fail"));
  await f.m.install(f.request(1)); assert.equal((await f.record()).current.revision, f.request(1).revision);
});

test("pending removal tolerates only missing inventoried files and finishes after restart", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const record = await f.record();
  await unlink(join(record.current.installPath, "src", "LICENSE"));
  await assert.rejects(f.m.startEngine(command), /missing/);
  await writeFile(join(f.root, "omlx", "install.json"), JSON.stringify({ ...record, removalPending: true }));
  await f.m.start(); await assert.rejects(f.m.startEngine(command), /incomplete removal/);
  await f.m.remove(command); assert.equal((await f.record()).current, undefined);
});

test("missing inventory never authorizes removal of a nonempty recorded build", async (t) => {
  const f = await fixture(t); await f.m.install(f.request()); const record = await f.record();
  await unlink(join(record.current.installPath, ".orvlet-files.json"));
  await writeFile(join(f.root, "omlx", "install.json"), JSON.stringify({ ...record, removalPending: true }));
  await assert.rejects(f.m.remove(command), /inventory.*missing/);
  assert.equal(await readFile(join(record.current.installPath, "src", "LICENSE"), "utf8"), "MIT fixture license; NOT an upstream binary\n");
});

test("retained disconnected model paths are preserved instead of rewritten or created", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  await f.m.startEngine(command); await f.m.stopEngine(command);
  const settings = join(f.root, "omlx", "data", "settings.json");
  const value = JSON.parse(await readFile(settings, "utf8"));
  value.model.model_dirs = [join(f.directory, "disconnected-volume", "models")];
  const original = JSON.stringify(value); await writeFile(settings, original);
  await assert.rejects(f.m.startEngine(command), /external volumes/);
  assert.equal(await readFile(settings, "utf8"), original);
  await assert.rejects(readdir(join(f.directory, "disconnected-volume")));
  await f.m.remove(command); assert.equal(await readFile(settings, "utf8"), original);
});
