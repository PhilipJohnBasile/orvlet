// Agent startup compile cache (specs/standalone-desktop.md, "Agent startup compile cache").
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { buildAgentCompileCacheEnv } from "../src/orvlet-agent/agentCompileCacheEnv.js";

const execPath = "/Applications/Orvlet.app/Contents/MacOS/Orvlet";

test("the Host's own runtime running the bundle gets the cache and the scrub marker", () => {
  assert.deepEqual(
    buildAgentCompileCacheEnv({ command: execPath, env: { ELECTRON_RUN_AS_NODE: "1" } }, { dataRootDir: "/u/.orvlet", execPath, env: {} }),
    { NODE_COMPILE_CACHE: "/u/.orvlet/cache/node-compile-cache", ORVLET_NODE_COMPILE_CACHE_SCRUB: "1" },
  );
});

test("other commands and a user's own compile-cache settings get nothing", () => {
  const options = { dataRootDir: "/u/.orvlet", execPath, env: {} };
  assert.deepEqual(buildAgentCompileCacheEnv({ command: "/u/bin/orvlet-agent" }, options), {});
  assert.deepEqual(buildAgentCompileCacheEnv({ command: "/repo/node_modules/.bin/tsx" }, options), {});
  assert.deepEqual(buildAgentCompileCacheEnv({ command: execPath }, { ...options, env: { NODE_COMPILE_CACHE: "/mine" } }), {});
  assert.deepEqual(buildAgentCompileCacheEnv({ command: execPath }, { ...options, env: { NODE_DISABLE_COMPILE_CACHE: "1" } }), {});
  assert.deepEqual(buildAgentCompileCacheEnv({ command: execPath, env: { NODE_COMPILE_CACHE: "/x" } }, options), {});
});

test("the bundle prelude scrubs the Host's variables, keeps the cache on, and caches into the local root", async () => {
  const buildScript = pathToFileURL(join(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/scripts/build.mjs")).href;
  const { compileCachePrelude } = (await import(buildScript)) as { compileCachePrelude: string };
  const root = mkdtempSync(join(tmpdir(), "orvlet-compile-cache-"));
  try {
    const hostCache = join(root, "host-cache");
    const script = `${compileCachePrelude}\nconst m = require("node:module");\nprocess.stdout.write(JSON.stringify({ dir: m.getCompileCacheDir?.() ?? null, env: process.env.NODE_COMPILE_CACHE ?? null, marker: process.env.ORVLET_NODE_COMPILE_CACHE_SCRUB ?? null, childEnv: require("node:child_process").execFileSync(process.execPath, ["-p", "process.env.NODE_COMPILE_CACHE ?? null"], { encoding: "utf8" }).trim() }));`;
    const scriptPath = join(root, "probe.cjs");
    writeFileSync(scriptPath, script);
    const fromHost = JSON.parse(
      execFileSync(process.execPath, [scriptPath], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ORVLET_STORAGE_DIR: join(root, "storage"), NODE_COMPILE_CACHE: hostCache, ORVLET_NODE_COMPILE_CACHE_SCRUB: "1" },
      }),
    );
    assert.equal(fromHost.env, null, "NODE_COMPILE_CACHE removed from the agent's environment");
    assert.equal(fromHost.marker, null);
    assert.equal(fromHost.childEnv, "null", "a command the agent runs does not inherit it");
    assert.ok(String(fromHost.dir).startsWith(hostCache), "the Host's cache stays enabled for this process");
    assert.ok(readdirSync(hostCache).length > 0, "the probe script was cached");

    const standalone = JSON.parse(
      execFileSync(process.execPath, [scriptPath], { encoding: "utf8", env: { PATH: process.env.PATH, ORVLET_STORAGE_DIR: join(root, "storage") } }),
    );
    assert.ok(String(standalone.dir).startsWith(join(root, "storage", "cache", "node-compile-cache")));

    const disabled = JSON.parse(
      execFileSync(process.execPath, [scriptPath], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ORVLET_STORAGE_DIR: join(root, "storage2"), NODE_DISABLE_COMPILE_CACHE: "1" },
      }),
    );
    assert.equal(disabled.dir, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
