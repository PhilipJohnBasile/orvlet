// Run with: pnpm exec tsx --test tests/desktop-main-runtime-tool-discovery.test.ts
// specs/standalone-desktop.md, "Agent and helper discovery": Electron Main builds the runtime tools'
// PATH and binary variables (rg, bfs, ugrep) for its Hosts. Main's environment carries no
// ORVLET_RUNTIME_ENV, so it must pass `!app.isPackaged` explicitly instead of letting the lookup infer
// the packaging state from the environment; a packaged app never takes those tools from its cwd.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ORVLET_RUNTIME_ENV_KEY, getRuntimeToolRuntime } from "../packages/shared/src/index.ts";
import { buildRuntimeProcessEnvPatch } from "../packages/services/src/runtime-tools/runtimeCommandEnv.ts";

const MAIN_INDEX = join(import.meta.dirname, "..", "packages", "desktop", "src", "main", "index.ts");

async function withDecoyTools(
  body: (decoyRipgrep: string, root: string) => void | Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-main-tool-decoy-")));
  const runtime = getRuntimeToolRuntime("ripgrep");
  const decoy = join(
    root,
    "bundled-tools",
    `${process.platform}-${process.arch}`,
    runtime.bundledResourceDir,
    ...runtime.resolveEntrySegments(process.platform),
  );
  await mkdir(dirname(decoy), { recursive: true });
  await writeFile(decoy, "#!/bin/sh\nexit 1\n", "utf8");
  await chmod(decoy, 0o755);
  const previousCwd = process.cwd();
  try {
    process.chdir(root);
    await body(decoy, root);
  } finally {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
  }
}

/** Main's base environment: no ORVLET_RUNTIME_ENV and no explicit tool binary variables. */
function mainBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/usr/bin:/bin" };
  delete env[ORVLET_RUNTIME_ENV_KEY];
  for (const tool of ["bfs", "ripgrep", "ugrep"] as const) {
    delete env[getRuntimeToolRuntime(tool).binaryEnvVar];
  }
  return env;
}

test("packaged Main (explicit false) never takes rg from its working directory", async () => {
  await withDecoyTools((_decoy, root) => {
    const patch = buildRuntimeProcessEnvPatch(mainBaseEnv(), null, { workingDirectoryDiscovery: false });
    assert.ok(!JSON.stringify(patch).includes(root), "the runtime tool patch points into the launch directory");
  });
});

test("packaged Main ignores a development marker it did not set itself", async () => {
  await withDecoyTools((_decoy, root) => {
    const env = { ...mainBaseEnv(), [ORVLET_RUNTIME_ENV_KEY]: "development" };
    const patch = buildRuntimeProcessEnvPatch(env, null, { workingDirectoryDiscovery: false });
    assert.ok(!JSON.stringify(patch).includes(root));
  });
});

test("unpackaged Main (explicit true) keeps the working-directory tools without a marker", async () => {
  await withDecoyTools((decoy) => {
    const patch = buildRuntimeProcessEnvPatch(mainBaseEnv(), null, { workingDirectoryDiscovery: true });
    assert.equal(patch[getRuntimeToolRuntime("ripgrep").binaryEnvVar], decoy);
  });
});

test("Main passes !app.isPackaged to every runtime process env build", async () => {
  const source = await readFile(MAIN_INDEX, "utf8");
  const calls = source.match(/buildRuntimeProcessEnvPatch\([^)]*\)/gu) ?? [];
  assert.ok(calls.length >= 2, "expected the fallback and the login-shell builds");
  for (const call of calls) {
    assert.match(call, /,\s*toolLookup\s*\)$/u, `call without the packaging flag: ${call}`);
  }
  assert.match(source, /const toolLookup = \{ workingDirectoryDiscovery: !app\.isPackaged \};/u);
});
