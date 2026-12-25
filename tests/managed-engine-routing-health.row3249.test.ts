import { createManagedEngineStore } from "../packages/desktop/src/main/managedEngines/managedEngineStore.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { managedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { inspectManagedEngineHealth } from "../packages/desktop/src/main/managedEngines/managedEngineHealth.ts";
import { ownsOllamaListener } from "../packages/desktop/src/main/managedEngines/managedOllamaListener.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";
import { createManagedEngineLaunchAdmission } from "../packages/desktop/src/main/managedEngines/managedEngineLaunchAdmission.ts";
import { validateRemovalBuild } from "../packages/desktop/src/main/managedEngines/managedEngineRemoval.ts";
import { sealComfyTree } from "../packages/desktop/src/main/managedEngines/managedComfyTree.ts";
import { sealOmlxTree } from "../packages/desktop/src/main/managedEngines/managedOmlxTree.ts";
import { within } from "../packages/desktop/src/main/managedEngines/managedEngineProcess.ts";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function seedInstalledLlamaBuild(
  root: string,
  revision: { tag: string; commit: string },
  binaryContent: string,
) {
  const recipe = managedEngineRecipe("llama.cpp");
  const buildDir = join(root, "llama.cpp", revision.commit);
  const binDir = join(buildDir, "bin");
  await mkdir(binDir, { recursive: true });
  const executablePath = join(binDir, "llama-server");
  await writeFile(executablePath, binaryContent, { mode: 0o755 });
  await writeFile(join(buildDir, "LICENSE"), "MIT License fixture\n");
  return {
    revision: revision.commit,
    tag: revision.tag,
    recipeVersion: recipe.recipeVersion,
    installPath: buildDir,
    executablePath,
    executableSha256: sha256(binaryContent),
    sourceUrl: recipe.sourceUrl,
    builtAt: "2026-11-20T00:00:00.000Z",
    buildDevices: ["MTL0: Apple M4 Max"],
  };
}

test("active-engine routing persists across restart, blocks uninstalled engines, rejects symlinks, and resets on removal", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3249-routing-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recipe = managedEngineRecipe("llama.cpp");
  const v1 = recipe.revisions[0]!;
  const v2 = recipe.revisions[1]!;

  const deps = {
    root,
    recipes: [recipe],
    logger: { info() {}, warn() {} },
    isExecutable: async () => false,
    readEnvironment: async () => ({}),
    portAnswers: async () => false,
  };

  let manager = createManagedEngineManager(deps);
  t.after(() => manager.dispose());
  await manager.start();

  const initial = await manager.status();
  assert.equal(initial.activeEngine, "orvlet-engine");

  await assert.rejects(() => manager.setActive({ engine: "llama.cpp" }), /Install llama\.cpp before setting/u);

  const b1 = await seedInstalledLlamaBuild(root, v1, "llama-server-v1-binary");
  const b2 = await seedInstalledLlamaBuild(root, v2, "llama-server-v2-binary");
  await writeFile(
    join(root, "llama.cpp", "install.json"),
    JSON.stringify({
      version: 1,
      engine: "llama.cpp",
      current: b2,
      previous: b1,
      modelPath: "/models/keep.gguf",
      updatedAt: "2026-11-20T00:00:00.000Z",
    }),
  );

  // Activate installed managed engine and verify persistence across restart.
  const activated = await manager.setActive({ engine: "llama.cpp" });
  assert.equal(activated.activeEngine, "llama.cpp");
  await manager.dispose();

  manager = createManagedEngineManager(deps);
  await manager.start();
  assert.equal((await manager.status()).activeEngine, "llama.cpp");

  // Rollback swaps v2 -> v1 while preserving activeEngine.
  const rolledBack = await manager.rollback({ engine: "llama.cpp" });
  assert.equal(rolledBack.engines[0]!.current!.revision, v1.commit);
  assert.equal(rolledBack.engines[0]!.previous!.revision, v2.commit);
  assert.equal(rolledBack.activeEngine, "llama.cpp");

  // Health inspection reports stopped + verified executable.
  const stoppedHealth = await manager.inspectHealth({ engine: "llama.cpp" });
  assert.equal(stoppedHealth.state, "stopped");
  assert.equal(stoppedHealth.executableIntact, true);
  assert.equal(stoppedHealth.installedVersion, v1.tag);

  // Tamper with executable -> health inspection reports corrupted!
  await writeFile(b1.executablePath, "tampered-bytes");
  const corruptedHealth = await manager.inspectHealth({ engine: "llama.cpp" });
  assert.equal(corruptedHealth.state, "corrupted");
  assert.equal(corruptedHealth.executableIntact, false);

  // A healthy retained destination can recover a damaged current build. The bad bytes stay
  // referenced as the previous build so removal still fails closed until they are repaired.
  const recovered = await manager.rollback({ engine: "llama.cpp" });
  assert.equal(recovered.engines[0]!.current!.revision, v2.commit);
  assert.equal(recovered.engines[0]!.previous!.revision, v1.commit);
  await assert.rejects(manager.remove({ engine: "llama.cpp" }), /SHA-256 mismatch/u);

  // Restore valid binary and remove managed engine -> activeEngine resets to orvlet-engine, modelPath kept.
  await writeFile(b1.executablePath, "llama-server-v1-binary");
  const removed = await manager.remove({ engine: "llama.cpp" });
  assert.equal(removed.engines[0]!.current, undefined);
  assert.equal(removed.engines[0]!.modelPath, "/models/keep.gguf");
  assert.equal(removed.activeEngine, "orvlet-engine");
  await manager.dispose();

  // Symlinked .active-engine.json fails closed without modifying target.
  const outside = join(root, "outside-active.json");
  await writeFile(outside, JSON.stringify({ version: 1, activeEngine: "orvlet-engine" }));
  await rm(join(root, ".active-engine.json"), { force: true });
  await symlink(outside, join(root, ".active-engine.json"));
  const symlinked = createManagedEngineManager(deps);
  t.after(() => symlinked.dispose());
  await assert.rejects(() => symlinked.setActive({ engine: "orvlet-engine" }), /repair \.active-engine\.json/u);
  assert.equal(await readFile(outside, "utf8"), JSON.stringify({ version: 1, activeEngine: "orvlet-engine" }));
});

test("health inspection probes running loopback server version, degraded HTTP status, and unreachable state without retries", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3249-health-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recipe = managedEngineRecipe("llama.cpp");
  const v1 = recipe.revisions[0]!;
  const build = await seedInstalledLlamaBuild(root, v1, "llama-binary-bytes");

  const runningState = {
    record: {
      version: 1 as const,
      engine: "llama.cpp" as const,
      current: build,
      updatedAt: "2026-11-20T00:00:00.000Z",
    },
    serverState: "running" as const,
    server: {
      process: {
        pid: 9999,
        exit: undefined,
        exited: new Promise(() => undefined),
        terminate: async () => undefined,
      },
      revision: v1.commit,
      stopRequested: false,
    },
  };

  const store = createManagedEngineStore(root);
  await store.write(runningState.record);

  let calls = 0;
  const healthy = await inspectManagedEngineHealth({
    recipe,
    state: runningState,
    store,
    ownsListener: async () => true,
    port: 18088,
    fetchImpl: (async (url, init) => {
      calls++;
      assert.equal(String(url), "http://127.0.0.1:18088/health");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      return new Response(JSON.stringify({ status: "ok", version: "0.6.0" }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(calls, 1);
  assert.equal(healthy.state, "healthy");
  assert.equal(healthy.runningVersion, "0.6.0");
  assert.equal(healthy.executableIntact, true);

  const degraded = await inspectManagedEngineHealth({
    recipe,
    state: runningState,
    store,
    ownsListener: async () => true,
    port: 18088,
    fetchImpl: (async () => new Response("loading", { status: 503 })) as typeof fetch,
  });
  assert.equal(degraded.state, "degraded");

  let failCalls = 0;
  const unreachable = await inspectManagedEngineHealth({
    recipe,
    state: runningState,
    store,
    ownsListener: async () => true,
    port: 18088,
    fetchImpl: (async () => {
      failCalls++;
      throw new Error("ECONNREFUSED");
    }) as typeof fetch,
  });
  assert.equal(failCalls, 1, "must never retry health probes");
  assert.equal(unreachable.state, "unreachable");

  // Listener ownership failure BEFORE probe surfaces distinct ownership-mismatch state (not generic unreachable).
  let probeCalledOnPreMismatch = false;
  const preMismatch = await inspectManagedEngineHealth({
    recipe,
    state: runningState,
    store,
    ownsListener: async () => false,
    port: 18088,
    fetchImpl: (async () => {
      probeCalledOnPreMismatch = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(probeCalledOnPreMismatch, false);
  assert.equal(preMismatch.state, "ownership-mismatch");
  assert.match(preMismatch.detail, /Listener ownership was not established/u);

  // Listener ownership flip AFTER probe also surfaces ownership-mismatch.
  let ownershipChecks = 0;
  const postMismatch = await inspectManagedEngineHealth({
    recipe,
    state: runningState,
    store,
    ownsListener: async () => ++ownershipChecks === 1,
    port: 18088,
    fetchImpl: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as typeof fetch,
  });
  assert.equal(postMismatch.state, "ownership-mismatch");
  assert.match(postMismatch.detail, /Listener ownership changed during verification/u);
});

test("release-llmster health inspection probes /v1/models and validates .orvlet-incomplete marker size before reading", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3249-llmster-health-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseRecipe = managedEngineRecipe("lmstudio-llmster");
  const digest = "a".repeat(128);
  const revision = `sha512-${digest}`;
  const recipe = {
    ...baseRecipe,
    revisions: [
      {
        tag: "0.4.0",
        commit: revision,
        artifact: { url: "https://example.invalid/llmster.tgz", sha512: digest, size: 12 },
      },
    ],
  };
  const buildDir = join(root, "lmstudio-llmster", revision);
  const codeDir = join(buildDir, "code");
  await mkdir(codeDir, { recursive: true });
  const executablePath = join(codeDir, "llmster");
  await writeFile(executablePath, "llmster-bin", { mode: 0o755 });
  const treeSha256 = await sealOmlxTree(buildDir);
  const llmsterHome = join(root, "lmstudio-llmster", "data", "11111111-2222-3333-4444-555555555555", "home");
  await mkdir(llmsterHome, { recursive: true });
  const build = {
    revision,
    tag: "0.4.0",
    recipeVersion: recipe.recipeVersion,
    installPath: buildDir,
    executablePath,
    executableSha256: sha256("llmster-bin"),
    treeSha256,
    sourceUrl: recipe.sourceUrl,
    builtAt: "2026-11-20T00:00:00.000Z",
    buildDevices: [],
    daemonVersion: "0.4.0",
    llmsterHome,
    artifact: { url: "https://example.invalid/llmster.tgz", sha512: digest },
  };
  const record = {
    version: 1 as const,
    engine: "lmstudio-llmster" as const,
    current: build,
    updatedAt: "2026-11-20T00:00:00.000Z",
  };
  const store = createManagedEngineStore(root);
  await store.write(record);

  let probedUrl = "";
  const health = await inspectManagedEngineHealth({
    recipe,
    state: {
      record,
      serverState: "running",
      server: {
        process: { pid: 4444, exit: undefined, exited: new Promise(() => undefined), terminate: async () => undefined },
        revision,
        stopRequested: false,
      },
    },
    store,
    port: 1234,
    ownsListener: async () => true,
    fetchImpl: (async (url) => {
      probedUrl = String(url);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(probedUrl, "http://127.0.0.1:1234/v1/models");
  assert.equal(health.state, "healthy");

  // Oversized / wrong-size .orvlet-incomplete marker fails validation before reading.
  await writeFile(join(buildDir, ".orvlet-incomplete"), `${revision}\nextra-bytes`);
  await assert.rejects(() => validateRemovalBuild(store, recipe, record, build), /marker changed/u);
});

test("ownsOllamaListener enforces exclusive loopback bind and supports owned descendants while rejecting wildcard/foreign PIDs", async () => {
  // Single owned PID on 127.0.0.1 -> accepted without calling ps.
  assert.equal(
    await ownsOllamaListener(8080, 100, async (file) => {
      assert.equal(file, "/usr/sbin/lsof");
      return "p100\nf10\nn127.0.0.1:8080\n";
    }),
    true,
  );
  // IPv6 loopback [::1]:port -> accepted.
  assert.equal(
    await ownsOllamaListener(8080, 100, async () => "p100\nf10\nn[::1]:8080\n"),
    true,
  );
  // Multi-worker descendant PIDs of 100 on loopback -> accepted.
  assert.equal(
    await ownsOllamaListener(8188, 100, async (file) =>
      file === "/usr/sbin/lsof"
        ? "p101\nf10\nn127.0.0.1:8188\np102\nf11\nn127.0.0.1:8188\n"
        : "100 1\n101 100\n102 101\n",
    ),
    true,
  );
  // Wildcard / LAN binds -> rejected even for owned PID.
  for (const badAddr of ["*:8080", "0.0.0.0:8080", "[::]:8080", "192.168.1.5:8080"]) {
    assert.equal(
      await ownsOllamaListener(8080, 100, async () => `p100\nf10\nn${badAddr}\n`),
      false,
      `expected ${badAddr} to be rejected`,
    );
  }
  // Foreign PID on loopback -> rejected.
  assert.equal(
    await ownsOllamaListener(8080, 100, async (file) =>
      file === "/usr/sbin/lsof" ? "p999\nf10\nn127.0.0.1:8080\n" : "100 1\n999 1\n",
    ),
    false,
  );
  // Mix of owned descendant and unrelated foreign PID -> rejected.
  assert.equal(
    await ownsOllamaListener(8080, 100, async (file) =>
      file === "/usr/sbin/lsof"
        ? "p101\nf10\nn127.0.0.1:8080\np999\nf11\nn127.0.0.1:8080\n"
        : "100 1\n101 100\n999 1\n",
    ),
    false,
  );
});

test("waitForManagedEngineReady enforces listener ownership for llama.cpp and comfyui", async () => {
  for (const engineId of ["llama.cpp", "comfyui"] as const) {
    const recipe = managedEngineRecipe(engineId);
    const owned = {
      pid: 3333,
      exit: undefined,
      exited: new Promise<void>(() => undefined),
      terminate: async () => undefined,
    };
    await assert.rejects(
      () =>
        waitForManagedEngineReady({
          recipe,
          origin: "http://127.0.0.1:18080",
          ownsListener: async () => false,
          owned,
          fetchImpl: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as typeof fetch,
          timeoutMs: 40,
          pollIntervalMs: 10,
          quitting: () => false,
          within,
        }),
      /owned loopback listener/u,
    );
    await waitForManagedEngineReady({
      recipe,
      origin: "http://127.0.0.1:18080",
      ownsListener: async () => true,
      owned,
      fetchImpl: (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as typeof fetch,
      timeoutMs: 200,
      pollIntervalMs: 10,
      quitting: () => false,
      within,
    });
  }
});

test("managedEngineLaunchAdmission blocks python-venv (comfyui) and rejects executable symlinks", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3249-admission-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createManagedEngineStore(root);
  const comfyRecipe = managedEngineRecipe("comfyui");
  const comfyRev = comfyRecipe.revisions[0]!;
  const comfyDir = join(root, "comfyui", comfyRev.commit);
  await mkdir(join(comfyDir, "venv", "bin"), { recursive: true });
  await mkdir(join(comfyDir, "src"), { recursive: true });
  const comfyPy = join(comfyDir, "venv", "bin", "python");
  await writeFile(comfyPy, "python-bytes", { mode: 0o755 });
  await writeFile(join(comfyDir, "src", "main.py"), "print('ok')\n");
  await writeFile(join(comfyDir, "src", "LICENSE"), "GPL-3.0\n");
  const comfyTreeSha = await sealComfyTree(comfyDir, comfyRev.commit);
  await store.write({
    version: 1,
    engine: "comfyui",
    current: {
      revision: comfyRev.commit,
      tag: comfyRev.tag,
      recipeVersion: comfyRecipe.recipeVersion,
      installPath: comfyDir,
      executablePath: comfyPy,
      executableSha256: sha256("python-bytes"),
      treeSha256: comfyTreeSha,
      sourceUrl: comfyRecipe.sourceUrl,
      builtAt: "2026-11-20T00:00:00.000Z",
      buildDevices: [],
    },
    updatedAt: "2026-11-20T00:00:00.000Z",
  });

  const llamaRecipe = managedEngineRecipe("llama.cpp");
  const llamaBuild = await seedInstalledLlamaBuild(root, llamaRecipe.revisions[0]!, "llama-bin");
  // Replace executable with a symlink to a file with the same bytes -> must still be rejected.
  const outsideTarget = join(root, "outside-llama");
  await writeFile(outsideTarget, "llama-bin", { mode: 0o755 });
  await rm(llamaBuild.executablePath);
  await symlink(outsideTarget, llamaBuild.executablePath);
  await store.write({
    version: 1,
    engine: "llama.cpp",
    current: llamaBuild,
    updatedAt: "2026-11-20T00:00:00.000Z",
  });

  const states = new Map([
    ["comfyui", { serverState: "stopped" as const }],
    ["llama.cpp", { serverState: "stopped" as const }],
  ]);
  const admission = createManagedEngineLaunchAdmission({
    store,
    recipes: [llamaRecipe, comfyRecipe],
    stateOf: (r) => states.get(r.engine)!,
    serialize: (run) => run(),
    quitting: () => false,
    onChange: () => undefined,
  });

  const comfyReason = await admission.enrolledCommandUnavailableReason([comfyPy, "main.py"]);
  assert.match(comfyReason ?? "", /must be started from Managed engines/u);

  const llamaReason = await admission.enrolledCommandUnavailableReason([llamaBuild.executablePath]);
  assert.match(llamaReason ?? "", /ownership or executable has changed/u);
});
