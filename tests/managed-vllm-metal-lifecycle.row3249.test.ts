import assert from "node:assert/strict";
import test from "node:test";
import { managedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";

test("vLLM Metal pairs reviewed stable/dev wheels and official core without a global installer or model acquisition", () => {
  const recipe = managedEngineRecipe("vllm-metal");
  assert.equal(recipe.revisions[0]!.tag, "v0.33.0"); assert.match(recipe.revisions[1]!.tag, /dev/u);
  for (const revision of recipe.revisions) {
    const steps = planManagedEngineSteps(recipe, revision, "/private/build", { python3: "/existing/python3.12" });
    assert.ok(steps.some(s => s.argv.some(a => a.includes(revision.artifact!.sha256))));
    assert.ok(steps.some(s => s.argv.some(a => a.includes("v0.33.0rc3"))));
    assert.ok(steps.some(s => s.argv.includes("--copies")));
    assert.ok(!steps.some(s => s.argv.includes("brew") || s.argv.includes("install.sh")));
  }
  const args = managedEngineStartArguments(recipe, "/private/build", { modelPath: "/library/local", host: "127.0.0.1", port: 8026 });
  assert.ok(args.some(arg => arg.includes("vllm.entrypoints.openai.api_server") && arg.includes("MetalPlatform") && arg.includes("is_available")) && args.includes("/library/local")); assert.ok(!args.includes("--trust-remote-code"));
});

test("vLLM readiness refuses foreign listeners, wrong core versions and a different model root", async () => {
  const recipe = managedEngineRecipe("vllm-metal"); const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const run = (root = "/library/local", version = "0.33.0", owns = true) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8026", expectedModelPath: "/library/local", ownsListener: async () => owns,
    fetchImpl: async url => new Response(String(url).endsWith("/health") ? "" : JSON.stringify(String(url).endsWith("/version") ? { version } : { data: [{ id: "orvlet-managed-vllm-metal", root }] })), timeoutMs: 20, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  await assert.rejects(run("/foreign"), /owned loopback/u); await assert.rejects(run("/library/local", "foreign"), /owned loopback/u); await assert.rejects(run("/library/local", "0.33.0", false), /owned loopback/u); await run();
});

test("vLLM recipe uses the production owner for marker recovery, failed update/retry and retained pending removal", async t => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const { writeFile, readFile, rm, chmod, readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  // Inert private wheel stand-ins only; no upstream runtime or dependency download in this source test.
  await writeFile(f.python, `#!/usr/bin/env node
const fs=require('node:fs'),p=require('node:path'),a=process.argv;
if(a.includes('venv')){const d=a.at(-1);fs.mkdirSync(p.join(d,'bin'),{recursive:true});fs.copyFileSync(__filename,p.join(d,'bin','python'));fs.chmodSync(p.join(d,'bin','python'),0o755);process.exit(0)}
if(a.includes('pip')){if(fs.existsSync('${f.tools}/fail'))process.exit(23);fs.writeFileSync(a[a.indexOf('--report')+1],'{}');process.exit(0)}
if(a.includes('-c')){const c=a[a.indexOf('-c')+1];if(c.includes('shutil.copyfile'))fs.writeFileSync('PYTHON-LICENSE.txt','PSF fixture');else if(c.includes("version('vllm')")){const src=fs.readFileSync('src/server.cjs','utf8');console.log('0.33.0+cpu|'+src.match(/console.log\\('([0-9.]+)'\\)/)[1])}else console.log('3.12.16');process.exit(0)}
process.exit(77);
`); await chmod(f.python, 0o755);
  const recipe = { ...managedEngineRecipe("vllm-metal"), revisions: f.recipe.revisions.map(r => ({ ...r, artifact: { url: "https://fixture.invalid/inert.whl", sha256: "0".repeat(64) } })) };
  let fault = true; const manager = f.manager({ recipes: [recipe], removeIncompleteMarker: async path => { if (fault) throw new Error("vLLM finalization marker fault"); await rm(path); } }); t.after(() => manager.dispose());
  await manager.start(); const req = { engine: "vllm-metal" };
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[0]!.commit }), /marker|finalization/u); fault = false;
  await writeFile(join(f.tools, "fail"), "injected dependency failure");
  await assert.rejects(manager.install({ ...req, revision: recipe.revisions[1]!.commit }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, recipe.revisions[0]!.commit);
  await rm(join(f.tools, "fail")); await manager.install({ ...req, revision: recipe.revisions[1]!.commit }); await manager.rollback(req);
  const path = join(f.root, "vllm-metal", "install.json"); const record = JSON.parse(await readFile(path, "utf8"));
  const unknown = join(record.previous.installPath, "user-data"); await writeFile(unknown, "preserve");
  await assert.rejects(manager.remove(req), /unrecognized|unknown/u); assert.equal(await readFile(unknown, "utf8"), "preserve"); await rm(unknown);
  await writeFile(path, JSON.stringify({ ...record, removalPending: true })); await rm(record.current.executablePath);
  await assert.rejects(manager.startEngine(req), /incomplete removal/u); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined); assert.equal((await readdir(join(f.root, "vllm-metal", "licenses"))).length, 2);
});

test("owned IPC cleanup validates the entire fresh namespace and preserves unknown files and sockets", async t => {
  const { createVllmIpc } = await import("../packages/desktop/src/main/managedEngines/managedVllmMetalRuntime.ts");
  const { mkdtemp, mkdir, writeFile, readFile, lstat, rm, unlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os"); const { join, resolve } = await import("node:path"); const { createServer } = await import("node:net");
  const root = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "vi-fence-")); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(join(root, "tmp"));
  const ipc = await createVllmIpc(root); const directory = resolve(root, "revision", ipc.relativePath);
  const socket = join(directory, "12345678-1234-1234-1234-123456789abc"); const server = createServer();
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(socket, ok); }); t.after(() => { if (server.listening) server.close(); });
  const unknown = join(directory, "unrecognized-user-file"); await writeFile(unknown, "preserve");
  await assert.rejects(ipc.cleanup(), /unrecognized/u);
  assert.equal((await lstat(socket)).isSocket(), true); assert.equal(await readFile(unknown, "utf8"), "preserve");
  await new Promise<void>(ok => server.close(() => ok())); await unlink(unknown); await ipc.cleanup();
});

test("vLLM derived logging refuses edited settings and preserves existing runtime logs", async t => {
  const { prepareVllmLogging } = await import("../packages/desktop/src/main/managedEngines/managedVllmMetalRuntime.ts");
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "vllm-logs-")); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(join(root, "home"));
  const log = join(root, "home", "vllm-server.log"); await writeFile(log, "preserved");
  await prepareVllmLogging(root); await prepareVllmLogging(root); assert.equal(await readFile(log, "utf8"), "preserved");
  const config = join(root, "home", ".orvlet-vllm-logging.json"); await writeFile(config, "user change");
  await assert.rejects(prepareVllmLogging(root), /preserved/u); assert.equal(await readFile(config, "utf8"), "user change");
});
