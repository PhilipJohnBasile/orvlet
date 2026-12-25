import assert from "node:assert/strict";
import test from "node:test";
import { managedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";

test("SGLang pairs two reviewed Apple source releases with a private srt_mps installation", () => {
  const recipe = managedEngineRecipe("sglang");
  assert.deepEqual(recipe.revisions.map(r => r.tag), ["v0.5.22", "v0.5.23"]);
  for (const revision of recipe.revisions) {
    const steps = planManagedEngineSteps(recipe, revision, "/private/build", { python3: "/existing/python3.12" });
    assert.ok(steps.some(s => s.argv.some(a => a.endsWith("src/python[srt_mps]"))));
    assert.ok(steps.some(s => s.argv.includes("--copies")));
    assert.ok(!steps.some(s => s.argv.includes("brew") || s.argv.some(a => a.includes("all_mps"))));
  }
  const args = managedEngineStartArguments(recipe, "/private/build", { modelPath: "/library/local", host: "127.0.0.1", port: 8027 });
  assert.ok(args.includes("sglang.launch_server") && args.includes("/library/local") && args.includes("--skip-server-warmup"));
  assert.ok(!args.includes("--trust-remote-code"));
});

test("SGLang readiness requires owned listener, exact source version and canonical local model", async () => {
  const recipe = managedEngineRecipe("sglang"); const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const run = (root = "/library/local", version = "0.5.23", owns = true) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8027", expectedVersion: "0.5.23", expectedModelPath: "/library/local", ownsListener: async () => owns,
    fetchImpl: async url => new Response(String(url).endsWith("/health") ? "" : JSON.stringify(String(url).endsWith("/server_info") ? { version } : { model_path: root, served_model_name: "orvlet-managed-sglang" })), timeoutMs: 20, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  await assert.rejects(run("/foreign"), /owned loopback/u); await assert.rejects(run("/library/local", "foreign"), /owned loopback/u); await assert.rejects(run("/library/local", "0.5.23", false), /owned loopback/u); await run();
});

test("SGLang production owner preserves accepted builds through marker/update faults and pending removal", async t => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const { writeFile, readFile, rm, readdir } = await import("node:fs/promises"); const { join } = await import("node:path");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  const recipe = { ...managedEngineRecipe("sglang"), revisions: f.recipe.revisions };
  let fault = true; const manager = f.manager({ recipes: [recipe], removeIncompleteMarker: async path => { if (fault) throw new Error("SGLang finalization marker fault"); await rm(path); } }); t.after(() => manager.dispose());
  await manager.start(); const req = { engine: "sglang" as const };
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[0]!.commit }), /marker|finalization/u); fault = false;
  await writeFile(join(f.tools, "fail"), "injected dependency failure");
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[1]!.commit }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  await rm(join(f.tools, "fail")); await manager.install({ ...req, revision: recipe.revisions[1]!.commit });
  const path = join(f.root, "sglang", "install.json"); const before = JSON.parse(await readFile(path, "utf8"));
  const executable = before.previous.executablePath; const bytes = await readFile(executable); await writeFile(executable, Buffer.concat([bytes, Buffer.from("\nchanged")]));
  await assert.rejects(manager.rollback(req), /changed|hash|unrecognized/u); await writeFile(executable, bytes); await manager.rollback(req);
  const record = JSON.parse(await readFile(path, "utf8"));
  const report = JSON.parse(await readFile(join(record.current.installPath, "pip-report.json"), "utf8")); assert.equal(report.SGLANG_BUILD_RUST_EXTS, "none");
  const unknown = join(record.previous.installPath, "user-data"); await writeFile(unknown, "preserve");
  await assert.rejects(manager.remove(req), /unrecognized|unknown/u); assert.equal(await readFile(unknown, "utf8"), "preserve"); await rm(unknown);
  await writeFile(path, JSON.stringify({ ...record, removalPending: true })); await rm(record.current.executablePath);
  await assert.rejects(manager.startEngine(req), /incomplete removal/u); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined); assert.equal((await readdir(join(f.root, "sglang", "licenses"))).length, 2);
});

test("SGLang private runtime refuses overlong paths and edited logs, preserving unknown sockets and ordinary files", async t => {
  const { prepareSglangRuntime } = await import("../packages/desktop/src/main/managedEngines/managedSglangRuntime.ts");
  const { mkdtemp, writeFile, readFile, lstat, rm } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path"); const { createServer } = await import("node:net");
  await assert.rejects(prepareSglangRuntime(`/not-created/${"x".repeat(150)}`), /socket limit/u);
  const root = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "sg-fence-")); t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await prepareSglangRuntime(root);
  const known = createServer(); const unknown = createServer();
  await new Promise<void>((ok, fail) => { known.once("error", fail); known.listen(join(runtime.tmpdir, "tmpabcdefgh"), ok); });
  await new Promise<void>((ok, fail) => { unknown.once("error", fail); unknown.listen(join(runtime.tmpdir, "foreign"), ok); });
  t.after(() => { if (known.listening) known.close(); if (unknown.listening) unknown.close(); });
  const ordinary = join(runtime.tmpdir, "preserved-file"); await writeFile(ordinary, "preserve");
  await assert.rejects(runtime.cleanup(), /unrecognized/u); assert.equal((await lstat(join(runtime.tmpdir, "tmpabcdefgh"))).isSocket(), true);
  await new Promise<void>(ok => unknown.close(() => ok())); await new Promise<void>(ok => known.close(() => ok())); await runtime.cleanup();
  assert.equal(await readFile(ordinary, "utf8"), "preserve");
  const config = join(root, "home", ".orvlet-sglang-logging.json"); await writeFile(config, "edited user data");
  await assert.rejects(prepareSglangRuntime(root), /preserved/u); assert.equal(await readFile(config, "utf8"), "edited user data");
});
