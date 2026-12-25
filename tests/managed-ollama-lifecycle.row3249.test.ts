import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { managedEngineCompatibility, managedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";
import { ollamaFixture } from "./fixtures/managed-ollama-fixture.row3249.ts";

async function fixture(t: TestContext) {
  const f = await ollamaFixture(); const m = f.manager();
  t.after(async () => { await m.dispose(); await rm(f.directory, { recursive: true, force: true }); });
  const request = (index = 0) => ({ engine: "ollama", revision: f.recipe.revisions[index]!.commit });
  return { ...f, m, request };
}
const command = { engine: "ollama" };

test("Ollama official pins, platform refusal and local preview expose license without starting or fetching", async (t) => {
  const recipe = managedEngineRecipe("ollama");
  assert.equal(recipe.license?.id, "MIT");
  assert.equal(managedEngineCompatibility(recipe, "linux", "x64").state, "unsupported");
  const f = await fixture(t);
  const preview = await f.m.preview(f.request());
  assert.equal(preview.license?.id, "MIT"); assert.equal(preview.steps.filter((s) => s.network).length, 2);
  assert.ok(preview.steps.some((s) => s.argv.includes("-p")));
  assert.equal((await f.m.status()).engines[0]!.current, undefined);
  await assert.rejects(readFile(join(f.root, "ollama", "install.json")));
  await assert.rejects(f.m.install({ engine: "ollama", revision: "f".repeat(40) }), /reviewed list/);
  const unsupported = f.manager({ recipes: [{ ...f.recipe, platforms: ["unsupported-host"] }] });
  t.after(() => unsupported.dispose());
  assert.match((await unsupported.preview(f.request())).blockers.join(" "), /No reviewed/);
  await assert.rejects(unsupported.install(f.request()), /No reviewed/);
  await assert.rejects(unsupported.startEngine(command), /No reviewed/);
});

test("production manager install/start/stop/update/rollback/remove preserves all data outside compact builds", async (t) => {
  const f = await fixture(t);
  await f.m.install(f.request());
  let record = await f.record();
  assert.deepEqual((await readdir(record.current.installPath)).sort(), ["LICENSE", "bin"]);
  await f.m.startEngine(command);
  assert.equal((await f.m.status()).engines[0]!.server.state, "running");
  const env = JSON.parse(await readFile(join(f.root, "ollama", "home", "environment.json"), "utf8"));
  assert.equal(env.home, join(f.root, "ollama", "home")); assert.equal(env.models, join(f.root, "ollama", "models"));
  assert.equal(env.noPrune, "1"); assert.equal(env.unexpected, undefined);
  await writeFile(join(env.models, "keep-model"), "preserve weights");
  await writeFile(join(env.home, "keep-setting"), "preserve settings");
  await assert.rejects(f.m.openWebUi(command), /no reviewed web UI/);
  await f.m.stopEngine(command);
  await assert.rejects(f.m.launchEnrolledEngine([record.current.executablePath, "serve"], () => { throw new Error("must not spawn"); }), /isolated home/);
  await f.m.stopEngine(command);
  await f.m.install(f.request(1));
  record = await f.record(); assert.equal(record.current.revision, f.request(1).revision); assert.equal(record.previous.revision, f.request().revision);
  await f.m.rollback(command); assert.equal((await f.record()).current.revision, f.request().revision);
  await f.m.install(f.request(1)); assert.equal((await f.record()).current.revision, f.request(1).revision);
  await f.m.remove(command); await f.m.remove(command);
  assert.equal((await f.record()).current, undefined);
  assert.equal(await readFile(join(env.models, "keep-model"), "utf8"), "preserve weights");
  assert.equal(await readFile(join(env.home, "keep-setting"), "utf8"), "preserve settings");
  assert.ok((await readdir(join(f.root, "ollama"))).includes("last-install.log"));
  const notices = await readdir(join(f.root, "ollama", "licenses"));
  assert.equal(notices.length, 2);
  assert.match(await readFile(join(f.root, "ollama", "licenses", notices[0]!), "utf8"), /source\/LICENSE.*|MIT fixture/su);
});

test("offline, failed update and cancellation keep the accepted build unchanged", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const before = await f.record();
  const offline = f.manager({ isOffline: () => true }); t.after(() => offline.dispose());
  await assert.rejects(offline.install(f.request(1)), /offline/);
  await writeFile(join(f.tools, "fail"), ""); await assert.rejects(f.m.install(f.request(1)), /failed/);
  assert.deepEqual(await f.record(), before); await rm(join(f.tools, "fail"));
  await writeFile(join(f.tools, "slow"), "");
  const pending = f.m.install(f.request(1));
  const rejected = assert.rejects(pending, /cancelled/);
  for (let i = 0; i < 200; i++) {
    if ((await f.m.status()).engines[0]!.operation?.step.startsWith("Build Ollama")) break;
    await delay(20);
  }
  await f.m.cancel(command); await rejected;
  assert.deepEqual(await f.record(), before);
  await rm(join(f.tools, "slow")); await f.m.install(f.request(1));
  assert.equal((await f.record()).current.revision, f.request(1).revision);
});

test("unclaimed folders, symlink roots and retained model symlinks fail closed", async (t) => {
  const f = await fixture(t);
  const unclaimed = join(f.root, "ollama", f.request().revision); await mkdir(unclaimed, { recursive: true });
  await writeFile(join(unclaimed, ".orvlet-incomplete"), "unknown owner");
  await f.m.start(); assert.match((await f.m.install(f.request())).engines[0]!.current!.installPath, /--[0-9a-f-]+$/u);
  assert.equal(await readFile(join(unclaimed, ".orvlet-incomplete"), "utf8"), "unknown owner");
  const alias = join(f.directory, "alias"); await symlink(f.root, alias);
  const linked = f.manager({ root: alias }); t.after(() => linked.dispose());
  await assert.rejects(linked.install(f.request(1)), /linked/);
  await f.m.install(f.request(1));
  await symlink(f.source, join(f.root, "ollama", "models"));
  await assert.rejects(f.m.startEngine(command), /linked/);
});

test("modified binaries and unknown build content refuse start/rollback/removal without deleting data", async (t) => {
  const f = await fixture(t); await f.m.install(f.request()); await f.m.install(f.request(1));
  const record = await f.record();
  const userData = join(record.previous.installPath, "personal-data"); await writeFile(userData, "keep");
  await assert.rejects(f.m.rollback(command), /unrecognized/);
  await assert.rejects(f.m.remove(command), /unrecognized/);
  assert.equal(await readFile(userData, "utf8"), "keep");
  await writeFile(record.current.executablePath, "changed");
  await assert.rejects(f.m.startEngine(command), /changed/);
});

test("foreign occupied listener survives refused start and removal", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const m = f.manager({ portFor: () => address.port, portAnswers: async () => true }); t.after(() => m.dispose());
  await assert.rejects(m.startEngine(command), /Another program/);
  await assert.rejects(m.remove(command), /still in use/);
  assert.equal(server.listening, true); assert.ok((await f.record()).current);
});

test("linked install logs and Ollama keys cannot redirect writes outside the owned folder", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "ollama"), { recursive: true });
  const external = join(f.directory, "external-data"); await writeFile(external, "external unchanged");
  const log = join(f.root, "ollama", "last-install.log"); await symlink(external, log);
  await assert.rejects(f.m.install(f.request()), /linked/);
  assert.equal(await readFile(external, "utf8"), "external unchanged");
  await rm(log); await f.m.install(f.request());
  const keyRoot = join(f.root, "ollama", "home", ".ollama"); await mkdir(keyRoot, { recursive: true });
  await symlink(external, join(keyRoot, "id_ed25519"));
  await assert.rejects(f.m.startEngine(command), /linked/);
  assert.equal(await readFile(external, "utf8"), "external unchanged");
});

test("restart with pending Ollama removal refuses Start and Update and only explicit Remove completes it", async (t) => {
  const f = await fixture(t); await f.m.install(f.request());
  const record = await f.record();
  await writeFile(join(f.root, "ollama", "install.json"), JSON.stringify({ ...record, removalPending: true }));
  const restarted = f.manager(); t.after(() => restarted.dispose()); await restarted.start();
  assert.equal((await restarted.status()).engines[0]!.removalPending, true);
  await assert.rejects(restarted.startEngine(command), /incomplete removal/);
  await assert.rejects(restarted.install(f.request(1)), /incomplete removal/);
  await restarted.remove(command); assert.equal((await f.record()).current, undefined);
});

test("old Go and a mismatched Ollama client version are rejected before accepting a build", async (t) => {
  const f = await fixture(t);
  const original = await readFile(f.go, "utf8");
  await writeFile(f.go, original.replace("go1.26.4", "go1.23.9"));
  await assert.rejects(f.m.install(f.request()), /Go 1.24 or later/);
  assert.equal((await f.m.status()).engines[0]!.current, undefined);
  await writeFile(f.go, original.replace("fs.chmodSync(target,0o755);", "fs.chmodSync(target,0o755);fs.writeFileSync(target,fs.readFileSync(target,'utf8').replaceAll('0.11.3','0.11.30'));"));
  await assert.rejects(f.m.install(f.request()), /pinned version/);
  assert.equal((await f.m.status()).engines[0]!.current, undefined);
});
