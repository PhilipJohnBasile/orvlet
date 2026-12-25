import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, readdir, rm, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { managedEngineRecipe, managedEngineCompatibility } from "../packages/shared/src/managed-engine-installs.ts";
import { managedEngineStartArguments, planManagedEngineSteps } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";
import { mtplxSandboxCommand, mtplxRuntimeEnvironment, validateMtplxModel } from "../packages/desktop/src/main/managedEngines/managedMtplxRuntime.ts";

test("MTPLX reviewed pins, platform, private dependency plan and bounded AR command are truthful", () => {
  const recipe = managedEngineRecipe("mtplx");
  assert.deepEqual(recipe.revisions.map(r => r.commit), ["9882703f3105363ddc37eca9f97aa09a1d387112", "15c8afd88913637952a36e61c8542e7856e053d6"]);
  assert.equal(recipe.license?.id, "Apache-2.0");
  assert.equal(managedEngineCompatibility(recipe, "linux", "x64").state, "unsupported");
  const steps = planManagedEngineSteps(recipe, recipe.revisions[0]!, "/private/build", { python3: "/existing/python3.12" });
  assert.ok(steps.some(step => step.argv.includes("--copies")));
  assert.ok(steps.some(step => step.network && step.argv.includes("--report")));
  const args = managedEngineStartArguments(recipe, "/private/build", { modelPath: "/library/local", host: "127.0.0.1", port: 8024 });
  assert.ok(args.includes("mtplx.server.openai")); assert.ok(args.includes("--no-load-mtp"));
  assert.equal(args[args.indexOf("--generation-mode") + 1], "ar");
  assert.equal(args[args.indexOf("--fan-mode") + 1], "default");
  assert.equal(args[args.indexOf("--ssd-session-cache") + 1], "off");
  assert.ok(!args.includes("--download") && !args.includes("--max") && !args.includes("--enable-thermal-poll"));
  const env = mtplxRuntimeEnvironment("/private", "/library/local");
  assert.equal(env.HF_HUB_OFFLINE, "1"); assert.equal(env.MTPLX_FAN_MODE, "default");
  assert.equal(env.MTPLX_SSD_SESSION_CACHE, "off"); assert.ok(!Object.keys(env).some(k => k.startsWith("RAPID_MLX_")));
});

test("MTPLX readiness requires the selected path, owned PID, AR mode and unchanged fan policy", async () => {
  const recipe = managedEngineRecipe("mtplx");
  const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const good = { ok: true, model: "orvlet-managed-mtplx", model_path: "/library/local", startup: { pid: 9876 }, fan_mode: "default", fan_boost_active: false, generation_mode: "ar", load_mtp: false };
  const run = (body: unknown, owns = true) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8024", expectedModelPath: "/library/local", ownsListener: async () => owns,
    fetchImpl: async () => new Response(JSON.stringify(body)), timeoutMs: 20, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  for (const body of [{ ...good, model_path: "/foreign" }, { ...good, startup: { pid: 12 } }, { ...good, fan_mode: "max" }, { ...good, generation_mode: "mtp" }, { ...good, load_mtp: true }, { ...good, fan_boost_active: true }]) await assert.rejects(run(body), /owned loopback/u);
  await assert.rejects(run(good, false), /owned loopback/u);
  await run(good);
});

test("MTPLX production owner recovers markers, retries failed updates, rolls back and completes retained removal", async (t) => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  const recipe = { ...managedEngineRecipe("mtplx"), revisions: f.recipe.revisions };
  const model = join(f.directory, "existing-model"); await mkdir(model);
  for (const [name, bytes] of Object.entries({ "config.json": '{"model_type":"qwen3_5"}', "tokenizer_config.json": '{}', "tokenizer.json": '{}', "model.safetensors": 'inert fixture model; never run' })) await writeFile(join(model, name), bytes);
  await validateMtplxModel(model, [f.directory]); await assert.rejects(validateMtplxModel(join(f.directory, "disconnected"), [f.directory]));
  let fault = true;
  const manager = f.manager({ recipes: [recipe], modelLibraryRoots: async () => [f.directory], chooseModelFile: async () => model,
    removeIncompleteMarker: async path => { if (fault) throw new Error("MTPLX marker fault"); await rm(path); } });
  t.after(() => manager.dispose()); await manager.start(); const req = { engine: "mtplx" };
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[0]!.commit }), /marker|finalization/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  fault = false; await manager.chooseModel(req);
  await writeFile(join(f.tools, "fail"), "injected pip failure");
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[1]!.commit }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  await rm(join(f.tools, "fail")); await manager.install({ ...req, revision: recipe.revisions[1]!.commit }); await manager.rollback(req);
  const recordPath = join(f.root, "mtplx", "install.json"); const accepted = JSON.parse(await readFile(recordPath, "utf8"));
  const unknown = join(accepted.current.installPath, "unrecognized-user-file"); await writeFile(unknown, "preserve");
  await assert.rejects(manager.remove(req), /unknown|unrecognized|inventory/u); assert.equal(await readFile(unknown, "utf8"), "preserve"); await rm(unknown);
  await writeFile(recordPath, JSON.stringify({ ...accepted, removalPending: true })); await rm(accepted.current.executablePath);
  await assert.rejects(manager.startEngine(req), /incomplete removal/u);
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[1]!.commit }), /incomplete removal/u);
  await manager.remove(req); assert.equal((await manager.status()).engines[0]!.current, undefined);
  assert.equal(await readFile(join(model, "model.safetensors"), "utf8"), "inert fixture model; never run");
  assert.ok((await readdir(join(f.root, "mtplx", "licenses"))).length >= 2);
});

test("MTPLX sandbox keeps a selected model read-only even inside the private root", { skip: process.platform !== "darwin" }, async (t) => {
  const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util");
  const root = await realpath(await mkdtemp(join(tmpdir(), "mtplx-sandbox-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const model = join(root, "model"); await mkdir(model); const file = join(model, "sentinel"); await writeFile(file, "original");
  const script = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(join(root, "private-log"))},'allowed');try{fs.writeFileSync(${JSON.stringify(file)},'changed');console.log('allowed')}catch(e){console.log(e.code)}`;
  const argv = mtplxSandboxCommand(root, [process.execPath, "-e", script], model);
  const result = await promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000 });
  assert.match(result.stdout, /EPERM|EACCES/u); assert.equal(await readFile(file, "utf8"), "original");
});
