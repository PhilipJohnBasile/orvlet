import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, readFile, rm, writeFile, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { managedEngineRecipe, managedEngineCompatibility } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { validateMlxServeArchiveListing } from "../packages/desktop/src/main/managedEngines/managedMlxServeRecipe.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";

test("native Zig recipe pins actual official bundles; unsafe archives refuse before extraction", () => {
  const recipe = managedEngineRecipe("mlx-serve");
  assert.equal(recipe.buildKind, "release-mlx-serve"); assert.equal(recipe.revisions.length, 2);
  assert.equal(managedEngineCompatibility(recipe, "linux", "x64").state, "unsupported");
  const steps = planManagedEngineSteps(recipe, recipe.revisions[0]!, "/owned", { git: "/usr/bin/git" });
  assert.ok(steps.some(step => step.check === "mlxserve-digest" && step.network));
  assert.ok(!steps.some(step => step.argv.some(arg => /pip|brew/u.test(arg))));
  const args = managedEngineStartArguments(recipe, "/owned/revision", { modelPath: "/library/model", host: "127.0.0.1", port: 8025 });
  assert.ok(args.includes("--no-plugins") && args.includes("--no-mtp") && args.includes("--no-drafter"));
  assert.ok(!args.includes("run") && !args.includes("pull") && !args.includes("--lan-discover"));
  for (const unsafe of ["/etc/passwd", "mlx-serve-macos-arm64/../../outside", "mlx-serve-macos-arm64evil/file", "mlx-serve-macos-arm64/./file"]) assert.throws(() => validateMlxServeArchiveListing(unsafe, false));
  for (const unsafe of ["lrwxr-xr-x 0 user group link -> /outside", "hrw-r--r-- 0 user group hard link", "crw-r--r-- 0 user group device"]) assert.throws(() => validateMlxServeArchiveListing(unsafe, true));
  assert.throws(() => validateMlxServeArchiveListing("x".repeat(64 * 1024), false));
  validateMlxServeArchiveListing("mlx-serve-macos-arm64/\nmlx-serve-macos-arm64/mlx-serve", false);
});

test("native readiness binds the reviewed version and resident selected model to the sampled owned listener", async () => {
  const recipe = managedEngineRecipe("mlx-serve");
  const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const row = { id: "model", loaded: true, state: "ready", bytes_resident: 1234 };
  const run = (model: unknown, version = "26.11.1", owns = true) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8025", expectedVersion: "26.11.1", expectedModelPath: "/library/model", ownsListener: async () => owns,
    fetchImpl: async url => new Response(JSON.stringify(String(url).endsWith("/health") ? { status: "ok" } : String(url).endsWith("/api/version") ? { version } : { data: [model] })), timeoutMs: 20, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  for (const bad of [{ ...row, loaded: false }, { ...row, id: "foreign" }, { ...row, bytes_resident: 0 }, { ...row, state: "loading" }]) await assert.rejects(run(bad), /owned loopback/u);
  await assert.rejects(run(row, "foreign"), /owned loopback/u); await assert.rejects(run(row, "26.11.1", false), /owned loopback/u); await run(row);
});

test("native production owner retains transactional markers, retries bad digest updates and bounded pending removal", async t => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  const run = promisify(execFile); const revisions = [];
  for (const [index, rev] of f.recipe.revisions.entries()) {
    const payload = join(f.directory, `payload${index}`); const base = join(payload, "mlx-serve-macos-arm64"); await mkdir(join(base, "lib"), { recursive: true });
    await writeFile(join(base, "mlx-serve"), `#!/bin/sh\necho 'mlx-serve ${rev.tag.slice(1)}'\n`); await chmod(join(base, "mlx-serve"), 0o755);
    for (const name of ["LICENSE", "LICENSE-APACHE-2.0", "NOTICE"]) await writeFile(join(base, name), `inert local fixture ${name}; never upstream runtime`);
    const archive = join(f.directory, `release${index}.tgz`); await run("/usr/bin/tar", ["-czf", archive, "-C", payload, "mlx-serve-macos-arm64"]);
    revisions.push({ ...rev, artifact: { url: `file://${archive}`, sha256: createHash("sha256").update(await readFile(archive)).digest("hex") } });
  }
  const model = join(f.directory, "existing-model"); await mkdir(model);
  for (const [name, bytes] of Object.entries({ "config.json": '{"model_type":"qwen3_5"}', "tokenizer_config.json": '{}', "tokenizer.json": '{}', "model.safetensors": 'inert model sentinel; never run' })) await writeFile(join(model, name), bytes);
  const recipe = { ...managedEngineRecipe("mlx-serve"), revisions }; let fault = true;
  const manager = f.manager({ recipes: [recipe], modelLibraryRoots: async () => [f.directory], chooseModelFile: async () => model, removeIncompleteMarker: async path => { if (fault) throw new Error("native marker fault"); await rm(path); } }); t.after(() => manager.dispose());
  await manager.start(); const req = { engine: "mlx-serve" }; await assert.rejects(manager.install({ ...req, revision: revisions[0]!.commit }), /marker|finalization/u);
  fault = false; await manager.chooseModel(req); const good = revisions[1]!.artifact.sha256; revisions[1]!.artifact.sha256 = "0".repeat(64);
  await assert.rejects(manager.install({ ...req, revision: revisions[1]!.commit }), /SHA-256/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, revisions[0]!.commit);
  revisions[1]!.artifact.sha256 = good; await manager.install({ ...req, revision: revisions[1]!.commit }); await manager.rollback(req);
  const recordPath = join(f.root, "mlx-serve", "install.json"); const record = JSON.parse(await readFile(recordPath, "utf8"));
  const original = await readFile(record.previous.executablePath); await writeFile(record.previous.executablePath, "tampered");
  await assert.rejects(manager.rollback(req), /changed|match|unrecognized/u); assert.equal(await readFile(record.previous.executablePath, "utf8"), "tampered"); await writeFile(record.previous.executablePath, original);
  const disconnected = model + "-unavailable"; await rename(model, disconnected);
  await assert.rejects(manager.startEngine(req)); await rename(disconnected, model);
  await mkdir(join(f.root, "mlx-serve", "home"), { recursive: true }); await writeFile(join(f.root, "mlx-serve", "home", "settings-sentinel"), "preserved");
  const alien = join(record.previous.installPath, "unknown-user-file"); await writeFile(alien, "preserve");
  await assert.rejects(manager.remove(req), /unknown|unrecognized/u); assert.equal(await readFile(alien, "utf8"), "preserve"); await rm(alien);
  await writeFile(recordPath, JSON.stringify({ ...record, removalPending: true })); await rm(record.current.executablePath);
  await assert.rejects(manager.startEngine(req), /incomplete removal/u); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined);
  assert.equal(await readFile(join(model, "model.safetensors"), "utf8"), "inert model sentinel; never run");
  assert.equal(await readFile(join(f.root, "mlx-serve", "home", "settings-sentinel"), "utf8"), "preserved");
  assert.equal((await readdir(join(f.root, "mlx-serve", "licenses"))).length, 2);
});
