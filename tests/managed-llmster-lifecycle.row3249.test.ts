import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { managedEngineRecipe, managedEngineRecordSchema } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { prepareLlmsterModel, waitForLlmsterReady } from "../packages/desktop/src/main/managedEngines/managedLlmsterRuntime.ts";
import { planManagedEngineSteps } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import type { SpawnProcess } from "../packages/desktop/src/main/managedEngines/managedEngineProcess.ts";

const recipe = managedEngineRecipe("lmstudio-llmster");
const installer = await readFile(new URL("./fixtures/llmster-installer-identity.row3249.txt", import.meta.url), "utf8");

test("production manager artifact install/update/failure/rollback/removal retains natural bootstrap data split", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "llmster-lifecycle-"))); t.after(() => rm(root, { recursive: true, force: true }));
  let digest = "a".repeat(128), fail = false, markerFault = false;
  let initializationChild: any;
  // Fake children only: intercept group termination; never signal an OS process.
  t.mock.method(process, "kill", ((pid: number) => {
    assert.equal(pid, -43210); assert.ok(initializationChild);
    initializationChild.emit("exit", 0, null); return true;
  }) as typeof process.kill);
  const spawnProcess = ((file, args, options) => {
    // Scripted child only: never executes Python, bootstrap, llmster or any installer.
    const argv = String(file).endsWith("sh") ? args.slice(3) : [file, ...args];
    const child = new EventEmitter() as any; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [null, child.stdout, child.stderr, new PassThrough()];
    child.pid = 43210; child.kill = () => true;
    setImmediate(async () => {
      try {
        if (fail) { child.emit("exit", 23, null); return; }
        const home = options.env.HOME;
        if (argv.includes("-I")) {
          const distribution = argv.at(-1); await mkdir(distribution); await writeFile(join(distribution, "llmster"), "distribution fixture"); await writeFile(join(distribution, "NOTICE"), "original terms fixture");
        } else if (argv.includes("bootstrap")) {
          const code = join(home, ".lmstudio", "llmster", "0.1.0-2"); await mkdir(code, { recursive: true });
          await writeFile(join(code, "llmster"), "daemon fixture");
          const internal = join(home, ".lmstudio", ".internal"); await mkdir(internal, { recursive: true });
          await mkdir(join(code, ".bundle", "bin", "bundled-models"), { recursive: true });
          await writeFile(join(code, ".bundle", "bin", "bundled-models", "nomic.gguf"), "bundled data fixture");
          await writeFile(join(internal, "llmster-install-location.json"), JSON.stringify({ path: join(code, "llmster"), cwd: code, argv: [] }));
        } else if (argv.includes("--start-timestamp")) {
          initializationChild = child;
          const internal = join(home, ".lmstudio", ".internal");
          const { rename } = await import("node:fs/promises");
          await rename(join(home, ".lmstudio/llmster/0.1.0-2/.bundle/bin/bundled-models"), join(internal, "bundled-models"));
          await writeFile(join(internal, "http-server.json"), JSON.stringify({ pid: child.pid, port: 41343 }));
          return;
        } else if (argv.includes("version")) child.stdout.write("0.1.0+2\n");
        else throw new Error("Unexpected spawn fixture command");
        child.emit("exit", 0, null);
      } catch (error) { child.emit("error", error); }
    });
    return child;
  }) as SpawnProcess;
  // Simulate Main interruption before install.json exists, including an unknown legacy slot.
  const orphan = join(root, recipe.engine, `sha512-${digest}--12345678-1234-4234-8234-123456789abc`);
  const legacyOrphan = join(root, recipe.engine, `sha512-${digest}`);
  for (const path of [orphan, legacyOrphan]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, ".orvlet-incomplete"), `${`sha512-${digest}`}\n`);
    await writeFile(join(path, "preserved"), "interrupted private data");
  }
  const manager = createManagedEngineManager({ root, recipes: [recipe], tools: { python3: "/fixture/python" }, spawnProcess,
    logger: { info() {}, warn() {} }, readEnvironment: async () => ({}), isExecutable: async () => false, portAnswers: async () => false,
    fetchImpl: async url => new Response(String(url).endsWith("install.sh") ? installer : digest),
    removeIncompleteMarker: async path => { if (markerFault) throw new Error("fixture finalization fault"); await rm(path); } });
  t.after(() => manager.dispose()); await manager.start(); const req = { engine: recipe.engine };
  await manager.resolveLatest(req); markerFault = true;
  await assert.rejects(manager.install({ ...req, revision: `sha512-${digest}` }), /finalization/u);
  const first = (await manager.status()).engines[0]!.current!;
  assert.notEqual(first.installPath, orphan); assert.notEqual(first.installPath, legacyOrphan);
  for (const path of [orphan, legacyOrphan]) assert.equal(await readFile(join(path, "preserved"), "utf8"), "interrupted private data");
  assert.equal(first.daemonVersion, "0.1.0+2"); assert.equal(first.artifact?.sha256, undefined);
  const preserved = join(first.llmsterHome!, ".lmstudio", ".internal", "bundled-models", "nomic.gguf");
  assert.equal(await readFile(preserved, "utf8"), "bundled data fixture");
  assert.ok(!first.llmsterHome!.startsWith(first.installPath + "/")); markerFault = false;
  digest = "b".repeat(128);
  const updateOrphan = join(root, recipe.engine, `sha512-${digest}--12345678-1234-4234-8234-123456789abc`);
  await mkdir(updateOrphan); await writeFile(join(updateOrphan, "preserved"), "interrupted update data");
  await manager.resolveLatest(req); fail = true;
  await assert.rejects(manager.install({ ...req, revision: `sha512-${digest}` }), /failed/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, first.revision);
  // Failed data is retained outside the revision slot; retry the same official identity.
  fail = false; await manager.install({ ...req, revision: `sha512-${digest}` });
  await manager.rollback(req); assert.equal((await manager.status()).engines[0]!.current?.revision, first.revision);
  await writeFile(join(first.installPath, "foreign-user-data"), "keep"); await assert.rejects(manager.remove(req), /unrecognized/u);
  await rm(join(first.installPath, "foreign-user-data")); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined);
  assert.equal(await readFile(preserved, "utf8"), "bundled data fixture");
  assert.equal(await readFile(join(updateOrphan, "preserved"), "utf8"), "interrupted update data");
  assert.equal(await readFile(join(orphan, "preserved"), "utf8"), "interrupted private data");
  assert.ok((await readdir(join(root, recipe.engine, "data"))).length >= 3);
  assert.equal(managedEngineRecordSchema.parse(JSON.parse(await readFile(join(root, recipe.engine, "install.json"), "utf8"))).removalPending, undefined);
});

test("readiness attributes daemon, SDK selected model and REST to the same owned instance", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "llmster-identity-"))); t.after(() => rm(home, { recursive: true, force: true }));
  const selected = join(home, "existing.gguf"); await writeFile(selected, "local fixture");
  const build = { llmsterHome: home, daemonVersion: "0.1.0+2" } as any;
  await prepareLlmsterModel(build, selected); const internal = join(home, ".lmstudio", ".internal"); await mkdir(internal, { recursive: true });
  await writeFile(join(internal, "http-server.json"), JSON.stringify({ pid: 12345, port: 41343 }));
  const path = `orvlet/${createHash("sha256").update(selected).digest("hex")}/model.gguf`;
  let wrong = false, owns = true, calls = 0, rest = true, disposed = 0, identifier = "", loseAfterRest = false, daemonVersion = "0.1.0+2";
  const run = () => waitForLlmsterReady({ build, modelPath: selected, port: 8030, owned: { pid: 12345 } as never, timeoutMs: 100, quitting: () => false,
    ownsListener: async () => owns, fetchImpl: async url => { if (loseAfterRest && String(url).endsWith("/v1/models")) owns = false; return new Response(JSON.stringify(String(url).endsWith("/lms-status") ? { package: "daemon", version: daemonVersion } : { data: [{ id: rest ? identifier : "foreign" }] })); },
    clientFor: base => {
      calls++; assert.equal(base, "ws://127.0.0.1:41343"); return { system: { listDownloadedModels: async () => [{ path, format: "gguf", modelKey: "selected-key" }], startHttpServer: async config => { assert.deepEqual(config, { port: 8030, cors: false }); } }, llm: { load: async (key, opts) => { assert.equal(key, "selected-key"); identifier = opts.identifier; return { getModelInfo: async () => ({ path: wrong ? "foreign" : path, identifier }) }; } }, [Symbol.asyncDispose]: async () => { disposed++; } } as never;
    } });
  await run(); assert.equal(disposed, 1);
  wrong = true; await assert.rejects(run(), /identity/u); wrong = false;
  rest = false; await assert.rejects(run(), /REST/u); rest = true;
  loseAfterRest = true; await assert.rejects(run(), /listener identity/u); loseAfterRest = false; owns = true;
  daemonVersion = "foreign-version"; await assert.rejects(run()); daemonVersion = "0.1.0+2";
  owns = false; const before = calls; await assert.rejects(run(), /readiness/u); assert.equal(calls, before);
});

test("artifact recipe refuses forged source identity and never runs git or owner lms", () => {
  assert.throws(() => planManagedEngineSteps(recipe, { tag: "0.1.0-2", commit: "a".repeat(40) }, "/private/build", {}), /artifact identity/u);
  const steps = planManagedEngineSteps(recipe, { tag: "0.1.0-2", commit: `sha512-${"a".repeat(128)}`, artifact: { url: "https://llmster.lmstudio.ai/download/0.1.0-2-darwin-arm64.full.tar.gz", sha512: "a".repeat(128) } }, "/private/build", { python3: "/existing/python" });
  assert.equal(steps.length, 2); assert.equal(steps[0]!.network, true); assert.equal(steps[1]!.network, false);
});

test("actual archive adapter verifies SHA512 and rejects traversal, special files and external links", async t => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { LLMSTER_EXTRACT } = await import("../packages/desktop/src/main/managedEngines/managedLlmsterRecipe.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "llmster-archive-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const run = promisify(execFile);
  // No download/installer execution: urllib reads only a newly generated tiny standard tar fixture.
  const harness = String.raw`
import io,tarfile,pathlib,hashlib,urllib.request,sys
root=pathlib.Path(sys.argv[1]);kind=sys.argv[2];archive=root/'fixture.tar.gz'
with tarfile.open(archive,'w:gz') as tf:
 entry=tarfile.TarInfo('../escape' if kind=='traversal' else 'llmster');entry.size=4
 if kind=='special':entry.type=tarfile.FIFOTYPE;entry.size=0
 if kind=='link':entry.type=tarfile.SYMTYPE;entry.linkname='/outside';entry.size=0
 tf.addfile(entry,io.BytesIO(b'test') if entry.size else None)
class LocalFixture:
 def open(self,request,fixture=archive,**kwargs):
  assert request.get_header('User-agent')=='Orvlet/managed-engine-installer'
  return fixture.open('rb')
urllib.request.build_opener=lambda *args:LocalFixture()
digest=hashlib.sha512(archive.read_bytes()).hexdigest() if kind!='checksum' else '0'*128
sys.argv=['adapter','https://fixture.invalid',digest,str(root/'out')]
exec(sys.stdin.read())
`;
  for (const kind of ["good", "checksum", "traversal", "special", "link"]) {
    const dir = join(root, kind); await mkdir(dir);
    const script = join(dir, "test.py"); await writeFile(script, harness.replace('exec(sys.stdin.read())', `exec(${JSON.stringify(LLMSTER_EXTRACT)})`));
    const action = run("/usr/bin/python3", ["-I", script, dir, kind]);
    if (kind === "good") { await action; assert.equal(await readFile(join(dir, "out", "llmster"), "utf8"), "test"); }
    else await assert.rejects(action, /SHA512 mismatch|Unsafe archive path|Special archive entry|External link/u);
  }
});


test("recorded llmster attempt paths bind exact artifact and one UUID child", async () => {
  const { recordedBuildDirectory } = await import("../packages/desktop/src/main/managedEngines/managedOllamaPaths.ts");
  const { createManagedEngineStore } = await import("../packages/desktop/src/main/managedEngines/managedEngineStore.ts");
  const store = createManagedEngineStore("/private/engines");
  const revision = `sha512-${"a".repeat(128)}`;
  const canonical = store.buildDirectory(recipe.engine, revision);
  const attempt = `${canonical}--12345678-1234-4234-8234-123456789abc`;
  for (const installPath of [canonical, attempt]) assert.equal(recordedBuildDirectory(store, recipe.engine, { revision, installPath } as never), installPath);
  for (const installPath of [attempt + "/child", attempt + "/../elsewhere", attempt.replace("sha512-a", "sha512-b"), canonical + "--unknown", "/outside"]) {
    assert.throws(() => recordedBuildDirectory(store, recipe.engine, { revision, installPath } as never), /private artifact attempt/u);
  }
});


test("initialization rejects a foreign PID and abort, awaiting only the fake owned child exit", async t => {
  const { initializeLlmster } = await import("../packages/desktop/src/main/managedEngines/managedLlmsterInitialize.ts");
  const { OutputTail } = await import("../packages/desktop/src/main/managedEngines/managedEngineProcess.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "llmster-init-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const internal = join(root, ".lmstudio/.internal"); await mkdir(internal, { recursive: true });
  await writeFile(join(internal, "http-server.json"), JSON.stringify({ pid: 999, port: 41343 }));
  let child: any, terminated = 0;
  t.mock.method(process, "kill", ((pid: number) => { assert.equal(pid, -43211); terminated++; child.emit("exit", 0, null); return true; }) as typeof process.kill);
  const spawnProcess = (() => { child = new EventEmitter(); child.pid = 43211; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [null, child.stdout, child.stderr, new PassThrough()]; return child; }) as SpawnProcess;
  const controller = new AbortController();
  const run = () => initializeLlmster({ code: root, home: root, profile: "(version 1)(deny network*)", env: {}, signal: controller.signal, tail: new OutputTail(), spawnProcess });
  await assert.rejects(run(), /owned instance/u); assert.equal(terminated, 1);
  controller.abort(); await assert.rejects(run(), /abort/iu); assert.equal(terminated, 2);
});

test("removable-code guard admits the exact setuptools path hook and refuses altered hooks and weights", async t => {
  const { assertNoLlmsterWeights } = await import("../packages/desktop/src/main/managedEngines/managedLlmsterRecipe.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "llmster-weight-guard-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "distutils-precedence.pth");
  await writeFile(path, "import os; var = 'SETUPTOOLS_USE_DISTUTILS'; enabled = os.environ.get(var, 'local') == 'local'; enabled and __import__('_distutils_hack').add_shim(); \n");
  await assertNoLlmsterWeights(root);
  await writeFile(path, "different unknown data"); await assert.rejects(assertNoLlmsterWeights(root), /Model data/u);
  await rm(path); await writeFile(join(root, "unknown.gguf"), "weights"); await assert.rejects(assertNoLlmsterWeights(root), /Model data/u);
});
