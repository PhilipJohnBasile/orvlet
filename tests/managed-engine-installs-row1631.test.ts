// Row 1631 (specs/managed-engine-installs-row-1631.md): Main's managed engine installs, driven
// against a local bare git repository fixture (no network) and scripted cmake, llama-server and
// python3 executables. The fixture commits stand in for the catalog pins, so these tests prove
// the fetch-by-commit, the HEAD check, the record (current + previous), update, rollback,
// cancel, start/stop, the port refusal and that a user's own llama-server is never changed.
//
// Run with: pnpm exec tsx --test tests/managed-engine-installs-row1631.test.ts
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  MANAGED_ENGINE_RECIPES,
  managedEngineHasMetalDevice,
  managedEngineRecordSchema,
  parseLlamaListDevices,
  type ManagedEngineRecipe,
  type ManagedEnginesStatus,
} from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager, type ManagedEngineManagerDependencies } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { planManagedEngineSteps } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";

const run = promisify(execFile);
const GIT = "/usr/bin/git";

/** A llama-server stand-in: --version, --list-devices, and /health + /v1/chat/completions on --port. */
const fakeLlamaServer = (version: string, devices: string) => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("version: ${version}"); process.exit(0); }
if (args[0] === "--list-devices") { console.log("Available devices:\\n${devices}"); process.exit(0); }
const port = Number(args[args.indexOf("--port") + 1]);
const model = args[args.indexOf("-m") + 1];
require("node:http").createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));
  if (req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [{ id: model, owned_by: "llamacpp" }] }));
  if (req.url === "/v1/chat/completions") return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "${version} answers" } }] }));
  res.statusCode = 404; res.end("{}");
}).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`;

/** cmake stand-in: configure makes the build folder, --build copies the fixture's server into build/bin. */
const FAKE_CMAKE = `#!/bin/sh
if [ "$1" = "-S" ]; then mkdir -p "$4" && echo "configured $2" && exit 0; fi
if [ "$1" = "--build" ]; then
  if [ -f "$2/../src/SLOW_BUILD" ]; then
    sleep 60 &
    child=$!
    echo "$child" > "$2/../slow-child.pid"
    wait "$child"
  fi
  mkdir -p "$2/bin" && cp "$2/../src/fake-llama-server.js" "$2/bin/llama-server" && chmod 755 "$2/bin/llama-server" && echo "[100%] Built target llama-server" && exit 0
fi
exit 3
`;

/** python3 stand-in: venv creates venv/bin/python (itself), pip and -c succeed, main.py serves /system_stats. */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "-m" && args[1] === "venv") { fs.mkdirSync(path.join(args.at(-1), "bin"), { recursive: true }); fs.copyFileSync(__filename, path.join(args.at(-1), "bin", "python")); fs.chmodSync(path.join(args.at(-1), "bin", "python"), 0o755); process.exit(0); }
if (args[0] === "-m" && args[1] === "pip") { console.log("Successfully installed fake-torch"); process.exit(0); }
if (args[0] === "-c") { console.log("2.9.0"); process.exit(0); }
const port = Number(args[args.indexOf("--port") + 1]);
require("node:http").createServer((req, res) => { res.end(JSON.stringify({ system: { comfyui_version: "fixture" } })); }).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`;

interface Fixture {
  readonly dir: string;
  readonly bare: string;
  readonly commits: { readonly v1: string; readonly v2: string; readonly noMetal: string; readonly slow: string };
  readonly comfy: { readonly bare: string; readonly v1: string; readonly v2: string };
  readonly toolsDir: string;
  readonly userBin: string;
  readonly userServer: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(GIT, args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  return stdout.trim();
}

async function commitFiles(work: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(work, name), content);
  }
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

async function makeBare(work: string, bare: string): Promise<void> {
  await git(work, "clone", "--quiet", "--bare", work, bare);
  await git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
}

async function createFixture(t: TestContext): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-managed-engines-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = join(dir, "llama-work");
  await mkdir(work);
  await git(work, "init", "--quiet", "--template=");
  const metal = "  MTL0: Apple Fixture GPU (1024 MiB, 1024 MiB free)";
  const v1 = await commitFiles(work, { LICENSE: "MIT fixture\n", "fake-llama-server.js": fakeLlamaServer("v1", metal) }, "v1");
  const v2 = await commitFiles(work, { "fake-llama-server.js": fakeLlamaServer("v2", metal) }, "v2");
  const noMetal = await commitFiles(work, { "fake-llama-server.js": fakeLlamaServer("cpu", "  CPU: Fixture CPU (1 MiB, 1 MiB free)") }, "cpu only");
  const slow = await commitFiles(work, { SLOW_BUILD: "1\n", "fake-llama-server.js": fakeLlamaServer("slow", metal) }, "slow");
  const bare = join(dir, "llama.git");
  await makeBare(work, bare);

  const comfyWork = join(dir, "comfy-work");
  await mkdir(comfyWork);
  await git(comfyWork, "init", "--quiet", "--template=");
  const c1 = await commitFiles(comfyWork, { LICENSE: "GPL fixture\n", "requirements.txt": "torch\n", "main.py": "print('fixture')\n" }, "c1");
  const c2 = await commitFiles(comfyWork, { "main.py": "print('fixture 2')\n" }, "c2");
  const comfyBare = join(dir, "comfy.git");
  await makeBare(comfyWork, comfyBare);

  const toolsDir = join(dir, "tools");
  await mkdir(toolsDir);
  await writeFile(join(toolsDir, "cmake"), FAKE_CMAKE);
  await writeFile(join(toolsDir, "python3"), FAKE_PYTHON);
  // A git that reports a different HEAD than the one fetched (an attacker-controlled or broken checkout).
  await writeFile(join(toolsDir, "git-lying"), `#!/bin/sh\nif [ "$1" = "-C" ] && [ "$3" = "rev-parse" ]; then echo 1111111111111111111111111111111111111111; exit 0; fi\nexec ${GIT} "$@"\n`);
  for (const name of ["cmake", "python3", "git-lying"]) await chmod(join(toolsDir, name), 0o755);

  // The user's own llama.cpp, as Homebrew would install it: never changed, started or stopped.
  const userBin = join(dir, "user-bin");
  await mkdir(userBin);
  const userServer = join(userBin, "llama-server");
  await writeFile(userServer, "#!/bin/sh\necho user llama-server\n");
  await chmod(userServer, 0o755);
  return { dir, bare, commits: { v1, v2, noMetal, slow }, comfy: { bare: comfyBare, v1: c1, v2: c2 }, toolsDir, userBin, userServer };
}

function fixtureRecipes(fixture: Fixture): ManagedEngineRecipe[] {
  const [llama, comfy] = MANAGED_ENGINE_RECIPES;
  return [
    {
      ...llama!,
      revisions: [
        { tag: "fixture-noMetal", commit: fixture.commits.noMetal },
        { tag: "fixture-slow", commit: fixture.commits.slow },
        { tag: "fixture-v1", commit: fixture.commits.v1 },
        { tag: "fixture-v2", commit: fixture.commits.v2 },
      ],
    },
    { ...comfy!, revisions: [{ tag: "c1", commit: fixture.comfy.v1 }, { tag: "c2", commit: fixture.comfy.v2 }] },
  ];
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function setup(t: TestContext, overrides: Partial<ManagedEngineManagerDependencies> = {}) {
  const fixture = await createFixture(t);
  // The manager builds in the real path (macOS TMPDIR is behind /var -> /private/var).
  const root = join(await realpath(fixture.dir), "data", "engines");
  const port = await freePort();
  const comfyPort = await freePort();
  const statuses: ManagedEnginesStatus[] = [];
  const opened: string[] = [];
  const model = join(fixture.dir, "tiny.gguf");
  await writeFile(model, "GGUF fixture");
  const env = { ...process.env, PATH: `${fixture.userBin}:${process.env.PATH ?? ""}` };
  const manager = createManagedEngineManager({
    root,
    logger: { info: () => undefined, warn: () => undefined },
    readEnvironment: async () => env,
    recipes: fixtureRecipes(fixture),
    sourceUrlFor: (recipe) => (recipe.engine === "llama.cpp" ? fixture.bare : fixture.comfy.bare),
    portFor: (recipe) => (recipe.engine === "llama.cpp" ? port : comfyPort),
    tools: { git: GIT, cmake: join(fixture.toolsDir, "cmake"), python3: join(fixture.toolsDir, "python3"), compiler: "/usr/bin/clang++", developerDir: "/fixture" },
    freeBytes: async () => 500 * 1024 ** 3,
    chooseModelFile: async () => model,
    onStatus: (status) => statuses.push(status),
    openExternal: async (url) => {
      opened.push(url);
    },
    openPath: async (path) => {
      opened.push(`file:${path}`);
      return "";
    },
    readyTimeoutMs: 10_000,
    stopTimeoutMs: 3_000,
    pollIntervalMs: 50,
    ...overrides,
  });
  t.after(() => manager.dispose());
  await manager.start();
  return { fixture, manager, root, port, comfyPort, statuses, model, opened };
}

const llama = (status: ManagedEnginesStatus) => status.engines.find((engine) => engine.engine === "llama.cpp")!;

async function fileFacts(path: string) {
  const info = await stat(path);
  return { sha256: createHash("sha256").update(await readFile(path)).digest("hex"), mtimeMs: info.mtimeMs, size: info.size };
}

test("the checked-in catalog pins full commits and the plan fetches exactly the pin and checks HEAD", () => {
  for (const recipe of MANAGED_ENGINE_RECIPES) {
    if (recipe.engine === "lmstudio-llmster") {
      assert.equal(recipe.revisions.length, 0, "llmster requires explicit official artifact resolution");
      continue;
    }
    assert.ok(recipe.revisions.length >= 2, `${recipe.engine} offers an update`);
    for (const revision of recipe.revisions) assert.match(revision.commit, /^[0-9a-f]{40}$/u);
    assert.ok(recipe.sourceUrl.startsWith("https://github.com/"));
  }
  const recipe = MANAGED_ENGINE_RECIPES[0]!;
  const revision = recipe.revisions[0]!;
  const steps = planManagedEngineSteps(recipe, revision, "/data/engines/llama.cpp/x", { git: "/usr/bin/git", cmake: "/opt/homebrew/bin/cmake" });
  const fetch = steps.find((step) => step.argv.includes("fetch"))!;
  assert.deepEqual(fetch.argv.slice(-2), [recipe.sourceUrl, revision.commit]);
  assert.equal(fetch.network, true);
  // The fetch and the build (llama-server's prebuilt web UI archive) are the only network steps.
  assert.deepEqual(steps.filter((step) => step.network).map((step) => step.label), [steps.find((step) => step.argv.includes("fetch"))!.label, "Build llama-server (downloads its prebuilt web UI)"]);
  assert.ok(steps.find((step) => step.argv.includes("-DGGML_METAL=ON"))!.argv.includes("-DLLAMA_USE_PREBUILT_UI=ON"));
  assert.ok(steps.some((step) => step.check === "head-equals-pin"));
  const configure = steps.find((step) => step.argv.includes("-DGGML_METAL=ON"));
  assert.ok(configure, "the build is configured for Metal");
  assert.ok(steps.some((step) => step.check === "metal-devices"));
  assert.deepEqual(parseLlamaListDevices("Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n  MTL0: Apple M5 Max (122000 MiB, 121999 MiB free)\n"), [
    "BLAS: Accelerate (0 MiB, 0 MiB free)",
    "MTL0: Apple M5 Max (122000 MiB, 121999 MiB free)",
  ]);
  assert.equal(managedEngineHasMetalDevice(["BLAS: Accelerate (0 MiB, 0 MiB free)"]), false);
});

test("install, update with the previous build kept, rollback, swap forward, start, chat and stop; the user's llama-server is untouched", async (t) => {
  const { fixture, manager, root, port, statuses, opened } = await setup(t);
  const userBefore = await fileFacts(fixture.userServer);

  const preview = await manager.preview({ engine: "llama.cpp", revision: fixture.commits.v1 });
  assert.equal(preview.kind, "install");
  assert.equal(preview.revision.commit, fixture.commits.v1);
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.untouchedInstalls[0], fixture.userServer, "the user's own llama-server is listed as untouched");
  assert.ok(preview.untouchedInstalls.every((path) => !path.startsWith(root)));
  assert.equal(preview.installPath, join(root, "llama.cpp", fixture.commits.v1));

  let status = await manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 });
  // The answer is taken after the operation cleared, so it never undoes the final broadcast.
  assert.equal(llama(status).operation, undefined);
  assert.equal(llama(statuses.at(-1)!).operation, undefined);
  const v1 = llama(status).current!;
  assert.equal(v1.revision, fixture.commits.v1);
  assert.equal(llama(status).previous, undefined);
  assert.deepEqual(v1.buildDevices, ["MTL0: Apple Fixture GPU (1024 MiB, 1024 MiB free)"]);
  assert.equal(v1.executablePath, join(root, "llama.cpp", fixture.commits.v1, "bin", "llama-server"));
  assert.equal((await fileFacts(v1.executablePath)).sha256, v1.executableSha256);
  assert.equal(await readFile(join(v1.installPath, "LICENSE"), "utf8"), "MIT fixture\n", "the license is kept with the build");
  await assert.rejects(stat(join(v1.installPath, "src")), "the source tree is removed after the build");
  await assert.rejects(stat(join(v1.installPath, ".orvlet-incomplete")));
  assert.ok(statuses.some((entry) => llama(entry).operation?.step.startsWith("Fetch commit")), "progress names the fetch step");
  assert.equal(llama(status).updateAvailable?.commit, fixture.commits.v2);

  await assert.rejects(manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 }), /already installed/u);
  await assert.rejects(manager.install({ engine: "llama.cpp", revision: "f".repeat(40) }), /reviewed list/u);

  await assert.rejects(manager.startEngine({ engine: "llama.cpp" }), /Choose a GGUF model/u);
  // Open web UI is refused until Orvlet's own build runs, and opens nothing.
  await assert.rejects(manager.openWebUi({ engine: "llama.cpp" }), /Start Orvlet's llama\.cpp first/u);
  await assert.rejects(manager.openWebUi({ engine: "llama.cpp", url: "https://example.com" }), /Unknown managed engine/u);
  assert.deepEqual(opened, []);
  status = await manager.chooseModel({ engine: "llama.cpp" });
  status = await manager.startEngine({ engine: "llama.cpp" });
  assert.equal(llama(status).server.state, "running");
  assert.deepEqual(await manager.openWebUi({ engine: "llama.cpp" }), { url: `http://127.0.0.1:${port}/` });
  assert.deepEqual(opened, [`http://127.0.0.1:${port}/`], "only the running engine's loopback address is opened");
  assert.equal(llama(status).server.revision, fixture.commits.v1);
  const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(((await chat.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content, "v1 answers");
  const v1Pid = llama(status).server.pid!;

  // Update: the running v1 is stopped, v2 is built, v1 is kept as previous.
  status = await manager.install({ engine: "llama.cpp", revision: fixture.commits.v2 });
  assert.equal(llama(status).server.state, "stopped");
  assert.throws(() => process.kill(v1Pid, 0), "the old server process is gone");
  assert.equal(llama(status).current!.revision, fixture.commits.v2);
  assert.equal(llama(status).previous!.revision, fixture.commits.v1);
  assert.equal(llama(status).updateAvailable, undefined);
  assert.notEqual(llama(status).current!.executableSha256, v1.executableSha256);
  assert.equal((await fileFacts(v1.executablePath)).sha256, v1.executableSha256, "the previous build is kept as it was");

  status = await manager.startEngine({ engine: "llama.cpp" });
  const answer2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(((await answer2.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content, "v2 answers");

  // Rollback swaps current and previous without fetching.
  status = await manager.rollback({ engine: "llama.cpp" });
  assert.equal(llama(status).current!.revision, fixture.commits.v1);
  assert.equal(llama(status).operation, undefined);
  assert.equal(llama(status).previous!.revision, fixture.commits.v2);
  assert.equal(llama(status).server.state, "stopped");
  status = await manager.startEngine({ engine: "llama.cpp" });
  const answer3 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(((await answer3.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content, "v1 answers");
  assert.deepEqual(llama(status).startCommand, [
    join(root, "llama.cpp", fixture.commits.v1, "bin", "llama-server"), "-m", llama(status).modelPath!, "--jinja", "--host", "127.0.0.1", "--port", String(port),
  ]);
  status = await manager.stopEngine({ engine: "llama.cpp" });
  assert.equal(llama(status).server.state, "stopped");
  await assert.rejects(manager.openWebUi({ engine: "llama.cpp" }), /web UI opens only while it runs/u);
  assert.equal(opened.length, 1, "a stopped engine's web UI is not opened");

  // Updating to the kept build swaps without a fetch.
  const swap = await manager.preview({ engine: "llama.cpp", revision: fixture.commits.v2 });
  assert.equal(swap.kind, "swap");
  assert.deepEqual(swap.steps, []);
  status = await manager.install({ engine: "llama.cpp", revision: fixture.commits.v2 });
  assert.equal(llama(status).current!.revision, fixture.commits.v2);
  assert.equal(llama(status).previous!.revision, fixture.commits.v1);
  assert.equal(llama(status).operation, undefined, "the swap's answer has no operation left");

  const record = managedEngineRecordSchema.parse(JSON.parse(await readFile(join(root, "llama.cpp", "install.json"), "utf8")));
  assert.equal(record.current!.revision, fixture.commits.v2);
  assert.equal(((await stat(join(root, "llama.cpp", "install.json"))).mode & 0o777), 0o600);
  assert.deepEqual((await readdir(join(root, "llama.cpp"))).sort(), [fixture.commits.v1, fixture.commits.v2, "install.json", "last-install.log"].sort());
  // The last install's full output is kept beside the record, owner-only.
  assert.equal(((await stat(join(root, "llama.cpp", "last-install.log"))).mode & 0o777), 0o600);
  assert.match(await readFile(join(root, "llama.cpp", "last-install.log"), "utf8"), /== 1\/\d+ Create an empty repository/u);

  assert.deepEqual(await fileFacts(fixture.userServer), userBefore, "the user's llama-server is unchanged (hash, mtime, size)");
});

test("a fetched HEAD that differs from the pin and a non-Metal build install nothing", async (t) => {
  const { fixture, manager, root, opened } = await setup(t);
  await manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 });

  const lying = createManagedEngineManager({
    root,
    logger: { info: () => undefined, warn: () => undefined },
    recipes: fixtureRecipes(fixture),
    sourceUrlFor: () => fixture.bare,
    tools: { git: join(fixture.toolsDir, "git-lying"), cmake: join(fixture.toolsDir, "cmake"), compiler: "/usr/bin/clang++" },
    freeBytes: async () => 500 * 1024 ** 3,
  });
  t.after(() => lying.dispose());
  await assert.rejects(lying.install({ engine: "llama.cpp", revision: fixture.commits.v2 }), /does not equal the pinned commit/u);
  await assert.rejects(stat(join(root, "llama.cpp", fixture.commits.v2)), "the mismatched build folder is removed");

  await assert.rejects(manager.install({ engine: "llama.cpp", revision: fixture.commits.noMetal }), /not a Metal build/u);
  await assert.rejects(stat(join(root, "llama.cpp", fixture.commits.noMetal)));
  // The failure keeps the last lines in the status and the whole output in last-install.log.
  const failed = llama(await manager.status());
  assert.equal(failed.hasLog, true);
  assert.ok((failed.logTail?.length ?? 0) > 0, "the last output lines are shown");
  const logFile = join(root, "llama.cpp", "last-install.log");
  const logText = await readFile(logFile, "utf8");
  assert.match(logText, /== 8\/8 Check the build lists a Metal device/u);
  assert.match(logText, /== failed: The build does not list a Metal device/u);
  await manager.openLog({ engine: "llama.cpp" });
  assert.deepEqual(opened, [`file:${logFile}`], "Show full log opens only that file");
  await assert.rejects(manager.openLog({ engine: "comfyui" }), /no failed ComfyUI install log/u);

  const status = await manager.status();
  assert.equal(llama(status).current!.revision, fixture.commits.v1, "the record still points at the working build");
  assert.equal(llama(status).previous, undefined);
  assert.match(llama(status).message ?? "", /Metal/u);
});

test("Cancel during the build ends the step's process group and removes the incomplete build", async (t) => {
  const { fixture, manager, root, statuses } = await setup(t);
  const install = manager.install({ engine: "llama.cpp", revision: fixture.commits.slow });
  const deadline = Date.now() + 15_000;
  while (!statuses.some((entry) => llama(entry).operation?.step.startsWith("Build llama-server"))) {
    assert.ok(Date.now() < deadline, "the build step started");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const pidFile = join(root, "llama.cpp", fixture.commits.slow, "slow-child.pid");
  let childPid = 0;
  while (!childPid) {
    assert.ok(Date.now() < deadline, "the fixture build spawned its child");
    const value = await readFile(pidFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    childPid = Number(value);
    if (!childPid) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.doesNotThrow(() => process.kill(childPid, 0), "the build's exact child is live before cancellation");
  await manager.cancel({ engine: "llama.cpp" });
  await assert.rejects(install, /cancelled/u);
  await assert.rejects(stat(join(root, "llama.cpp", fixture.commits.slow)));
  // Each step's watchdog watcher ends its group 3 s after the step ended (specs/process-lifecycle.md).
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  const { stdout: after } = await run("/bin/ps", ["-axo", "pid,ppid,command"], { maxBuffer: 64 * 1024 * 1024 });
  assert.doesNotMatch(after.split("\n").filter((line) => line.includes(fixture.dir)).join("\n"), /./u, "no build process or watcher is left");
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, "the build’s exact child ended with its group");
  assert.equal(llama(await manager.status()).current, undefined);
});

test("Start refuses a port that is already in use and signals nothing", async (t) => {
  const { fixture, manager, port } = await setup(t);
  await manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 });
  await manager.chooseModel({ engine: "llama.cpp" });
  const other = createServer().listen(port, "127.0.0.1");
  t.after(() => other.close());
  await new Promise((resolve) => other.once("listening", resolve));
  await assert.rejects(manager.startEngine({ engine: "llama.cpp" }), /already using port/u);
  assert.equal(other.listening, true, "the other program keeps running");
});

test("startup preserves an unclaimed build and a damaged record", async (t) => {
  const { fixture, root } = await setup(t);
  const leftover = join(root, "llama.cpp", fixture.commits.v2);
  await mkdir(leftover, { recursive: true });
  await writeFile(join(leftover, ".orvlet-incomplete"), "x");
  await writeFile(join(root, "llama.cpp", "install.json"), "{ not json");
  const manager = createManagedEngineManager({ root, logger: { info: () => undefined, warn: () => undefined }, recipes: fixtureRecipes(fixture) });
  await manager.start();
  assert.equal(await readFile(join(leftover, ".orvlet-incomplete"), "utf8"), "x");
  const status = await manager.status();
  assert.equal(llama(status).recordDamaged, true);
  assert.equal(await readFile(join(root, "llama.cpp", "install.json"), "utf8"), "{ not json", "the damaged record is left in place");
  const preview = await manager.preview({ engine: "llama.cpp", revision: fixture.commits.v1 });
  assert.ok(preview.blockers.some((blocker) => /could not be read/u.test(blocker)));
  await manager.dispose();
});

test("Work offline, missing tools and low disk block Install in the preview and refuse it", async (t) => {
  const { fixture, manager } = await setup(t, { isOffline: () => true, freeBytes: async () => 1024 ** 3, tools: { git: GIT } });
  const preview = await manager.preview({ engine: "llama.cpp", revision: fixture.commits.v1 });
  assert.ok(preview.blockers.some((blocker) => /Work offline/u.test(blocker)));
  assert.ok(preview.blockers.some((blocker) => /cmake was not found/u.test(blocker)));
  assert.ok(preview.blockers.some((blocker) => /C\+\+ compiler/u.test(blocker)));
  assert.ok(preview.blockers.some((blocker) => /Not enough free disk space/u.test(blocker)));
  await assert.rejects(manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 }));
  assert.equal(llama(await manager.status()).current, undefined);
});

test("ComfyUI uses the same record, update, rollback and start machinery", async (t) => {
  const { fixture, manager, comfyPort } = await setup(t);
  const comfy = (status: ManagedEnginesStatus) => status.engines.find((engine) => engine.engine === "comfyui")!;
  let status = await manager.install({ engine: "comfyui", revision: fixture.comfy.v1 });
  assert.equal(comfy(status).current!.revision, fixture.comfy.v1);
  assert.match(comfy(status).current!.executablePath, /venv\/bin\/python$/u);
  status = await manager.install({ engine: "comfyui", revision: fixture.comfy.v2 });
  assert.equal(comfy(status).previous!.revision, fixture.comfy.v1);
  status = await manager.rollback({ engine: "comfyui" });
  assert.equal(comfy(status).current!.revision, fixture.comfy.v1);
  status = await manager.startEngine({ engine: "comfyui" });
  assert.equal(comfy(status).server.state, "running");
  const stats = await fetch(`http://127.0.0.1:${comfyPort}/system_stats`);
  assert.equal(stats.status, 200);
  status = await manager.stopEngine({ engine: "comfyui" });
  assert.equal(comfy(status).server.state, "stopped");
});

test("a SIGKILLed Main leaves no managed engine behind (parent-death watchdog)", async (t) => {
  const { fixture, manager, root, port } = await setup(t);
  await manager.install({ engine: "llama.cpp", revision: fixture.commits.v1 });
  await manager.chooseModel({ engine: "llama.cpp" });
  await manager.dispose();
  // A separate "Main" process starts the engine, prints its pid and waits to be killed.
  const script = join(fixture.dir, "main.mts");
  const managerPath = new URL("../packages/desktop/src/main/managedEngines/managedEngineManager.ts", import.meta.url).pathname;
  await writeFile(script, `import { createManagedEngineManager } from ${JSON.stringify(managerPath)};
const manager = createManagedEngineManager({ root: ${JSON.stringify(root)}, logger: { info() {}, warn() {} }, recipes: ${JSON.stringify(fixtureRecipes(fixture))}, portFor: () => ${port}, readyTimeoutMs: 10000, pollIntervalMs: 50 });
const status = await manager.startEngine({ engine: "llama.cpp" });
console.log("PID " + status.engines[0].server.pid);
setInterval(() => {}, 1000);
`);
  // One process (no tsx wrapper), so the SIGKILL below hits the process that holds the watchdog pipe.
  const main = spawn(process.execPath, ["--import", "tsx", script], { cwd: new URL("..", import.meta.url).pathname, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => main.kill("SIGKILL"));
  const pid = await new Promise<number>((resolve, reject) => {
    let output = "";
    main.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /PID (\d+)/u.exec(output);
      if (match) resolve(Number(match[1]));
    });
    main.once("exit", () => reject(new Error(`main exited early: ${output}`)));
  });
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  process.kill(main.pid!, "SIGKILL");
  const deadline = Date.now() + 8_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the engine ended with its owner");
});
