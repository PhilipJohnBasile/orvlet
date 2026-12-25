import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { managedEngineRecipe, managedEngineCompatibility } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { validateRapidModel, rapidRuntimeEnvironment, rapidSandboxCommand } from "../packages/desktop/src/main/managedEngines/managedRapidRuntime.ts";

test("Rapid pinned recipe exposes explicit network install plan and non-downloading local start", () => {
  const recipe = managedEngineRecipe("rapid-mlx");
  assert.equal(recipe.revisions.length, 2);
  assert.equal(managedEngineCompatibility(recipe, "linux", "x64").state, "unsupported");
  const plan = planManagedEngineSteps(recipe, recipe.revisions[0]!, "/owned/build", { python3: "/existing/python3.12" });
  assert.ok(plan.some((s) => s.network && s.argv.includes("--report")));
  assert.ok(plan.some((s) => s.argv.includes("--copies")));
  const argv = managedEngineStartArguments(recipe, "/owned/build", { modelPath: "/library/existing", host: "127.0.0.1", port: 8023 });
  for (const flag of ["--no-telemetry", "--disable-version-check", "--disable-model-downloads", "--disable-disk-caches"]) assert.ok(argv.includes(flag));
  assert.ok(rapidSandboxCommand("/owned", argv).join(" ").includes("(deny network-outbound)"));
  assert.equal(rapidRuntimeEnvironment("/owned").HF_HUB_OFFLINE, "1");
});

test("local library selection validates installed files and refuses remote, missing, external, linked and remote-code models", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rapid-library-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = join(root, "installed"); await mkdir(model);
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "qwen3" }));
  await writeFile(join(model, "tokenizer_config.json"), "{}");
  await writeFile(join(model, "tokenizer.json"), "{}");
  await writeFile(join(model, "model.safetensors"), "fixture weights; not inference");
  await validateRapidModel(model, [root]);
  await assert.rejects(validateRapidModel("remote/model", [root]));
  await assert.rejects(validateRapidModel(join(root, "disconnected"), [root]));
  await assert.rejects(validateRapidModel(model, ["/unrelated"]), /library/u);
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "qwen3", auto_map: {} }));
  await assert.rejects(validateRapidModel(model, [root]), /remote code/u);
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "qwen3" }));
  await rm(join(model, "model.safetensors"));
  await symlink(join(root, "external"), join(model, "model.safetensors"));
  await assert.rejects(validateRapidModel(model, [root]), /linked/u);
});

test("Rapid readiness refuses a same-version foreign listener and a healthy server without a loaded model", async () => {
  const { waitForManagedEngineReady } = await import("../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts");
  const recipe = managedEngineRecipe("rapid-mlx");
  const owned = { pid: 999, exit: undefined, exited: new Promise(() => {}) } as never;
  const run = (owns: boolean, loaded: boolean) => waitForManagedEngineReady({ recipe, origin: "http://127.0.0.1:8023", owned,
    expectedVersion: "1.0.4", ownsListener: async () => owns,
    fetchImpl: async () => new Response(JSON.stringify({ status: "healthy", ready: true, model_loaded: loaded })),
    timeoutMs: 5, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  await assert.rejects(run(false, true), /owned loopback/u);
  await assert.rejects(run(true, false), /owned loopback/u);
  await run(true, true);
});

test("actual Rapid manager reuses sealed install/failed-update/retry/rollback/recorded-marker/removal protocols", async (t) => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const f = await omlxFixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const recipe = { ...managedEngineRecipe("rapid-mlx"), revisions: f.recipe.revisions };
  const model = join(f.directory, "local-model"); await mkdir(model);
  for (const [name, value] of Object.entries({ "config.json": '{"model_type":"qwen3"}', "tokenizer_config.json": '{}', "tokenizer.json": '{}', "model.safetensors": 'inert fixture; no inference' })) await writeFile(join(model, name), value);
  let markerFault = true;
  const manager = f.manager({ recipes: [recipe], chooseModelFile: async () => model, modelLibraryRoots: async () => [f.directory],
    removeIncompleteMarker: async path => { if (markerFault) throw new Error("injected recorded marker fault"); await rm(path); } });
  t.after(() => manager.dispose());
  const request = { engine: "rapid-mlx" };
  await manager.start();
  await assert.rejects(manager.install({ ...request, revision: recipe.revisions[0]!.commit }), /finalization|marker/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  markerFault = false;
  await manager.chooseModel(request);
  // Explicit Update recovers the accepted old marker, then a failing build preserves that record.
  await writeFile(join(f.tools, "fail"), "injected pip failure");
  await assert.rejects(manager.install({ ...request, revision: recipe.revisions[1]!.commit }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  await rm(join(f.tools, "fail"));
  await manager.install({ ...request, revision: recipe.revisions[1]!.commit });
  await manager.rollback(request);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  const before = await readFile(join(model, "model.safetensors"), "utf8");
  const recordPath = join(f.root, "rapid-mlx", "install.json");
  const accepted = JSON.parse(await readFile(recordPath, "utf8"));
  const unknown = join(accepted.current.installPath, "user-added-content"); await writeFile(unknown, "preserved");
  await assert.rejects(manager.remove(request), /unknown|unrecognized|inventory/u);
  assert.equal(await readFile(unknown, "utf8"), "preserved"); await rm(unknown);
  // Scoped retained fault fixture: a persisted pending-removal receipt and one already-unlinked inventoried file.
  await writeFile(recordPath, JSON.stringify({ ...accepted, removalPending: true }));
  await rm(accepted.current.executablePath);
  await assert.rejects(manager.startEngine(request), /incomplete removal/u);
  await assert.rejects(manager.install({ ...request, revision: recipe.revisions[1]!.commit }), /incomplete removal/u);
  await manager.remove(request);
  assert.equal((await manager.status()).engines[0]!.current, undefined);
  assert.equal(await readFile(join(model, "model.safetensors"), "utf8"), before);
  assert.ok((await readdir(join(f.root, "rapid-mlx", "licenses"))).length >= 2);
});

test("Rapid retained runtime preflight refuses hard-linked or symlinked private data before launch", async (t) => {
  const { ensureRapidRuntime } = await import("../packages/desktop/src/main/managedEngines/managedRapidRuntime.ts");
  const { link } = await import("node:fs/promises");
  const root = await realpath(await mkdtemp(join(tmpdir(), "rapid-runtime-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureRapidRuntime(root);
  const original = join(root, "outside-user-data"); await writeFile(original, "preserved");
  const alias = join(root, "home", "linked-data"); await link(original, alias);
  await assert.rejects(ensureRapidRuntime(root), /link/u);
  assert.equal(await readFile(original, "utf8"), "preserved");
  await rm(alias); await symlink(original, alias);
  await assert.rejects(ensureRapidRuntime(root), /link/u);
});

test("macOS runtime sandbox permits private writes but denies external writes and outbound network", { skip: process.platform !== "darwin" }, async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const outer = await realpath(await mkdtemp(join(tmpdir(), "rapid-sandbox-")));
  t.after(() => rm(outer, { recursive: true, force: true }));
  const root = join(outer, "private"); await mkdir(root);
  const outside = join(outer, "external-model-sentinel"); await writeFile(outside, "preserved");
  const script = `const fs=require('node:fs'),net=require('node:net');const result={};fs.writeFileSync(${JSON.stringify(join(root, "allowed"))},'private');try{fs.writeFileSync(${JSON.stringify(outside)},'changed');result.write='allowed'}catch(e){result.write=e.code}const socket=net.connect({host:'192.0.2.1',port:443});socket.setTimeout(2000);socket.on('error',e=>{result.network=e.code;console.log(JSON.stringify(result))});socket.on('timeout',()=>{socket.destroy();result.network='timeout';console.log(JSON.stringify(result))});`;
  const argv = rapidSandboxCommand(root, [process.execPath, "-e", script]);
  const result = await promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000 });
  const proof = JSON.parse(result.stdout);
  assert.match(proof.write, /EPERM|EACCES/u);
  assert.match(proof.network, /EPERM|EACCES/u);
  assert.equal(await readFile(outside, "utf8"), "preserved");
  assert.equal(await readFile(join(root, "allowed"), "utf8"), "private");
});
