// Run with: pnpm exec tsx --test tests/remote-server-pty-wrapper-row-155.test.ts
// The remote server bundle must carry the PTY wrapper that matches the shipped native pty.node
// (specs/remote-exec-environments.md, "Remote server PTY wrapper"). Real esbuild bundles of both
// wrappers, minified and not, are checked through their metafile inputs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateRemoteServerBundle } from "../packages/server/buildRemoteValidation.ts";
import { findNodePtySpawnHelperBeside } from "../packages/services/src/terminal/nodePtySpawnHelperPath.ts";

const serverRequire = createRequire(new URL("../packages/server/package.json", import.meta.url));
const { build } = serverRequire("esbuild") as typeof import("esbuild");

async function bundle(entry: string, minify: boolean) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    minify,
    external: ["./windowsTerminal"],
    plugins: [{ name: "native", setup: (b) => b.onResolve({ filter: /\.node$/ }, (a) => ({ path: a.path, external: true })) }],
    logLevel: "silent",
  });
  return { bundledInputs: Object.keys(result.metafile!.inputs), source: result.outputFiles![0]!.text };
}

for (const minify of [false, true]) {
  test(`a real ${minify ? "minified" : "unminified"} bundle of Microsoft node-pty is rejected`, async () => {
    const input = await bundle(serverRequire.resolve("node-pty"), minify);
    assert.throws(() => validateRemoteServerBundle(input), /must not include Microsoft node-pty/u);
  });

  test(`a real ${minify ? "minified" : "unminified"} bundle of the lydell wrapper is accepted`, async () => {
    const input = await bundle(serverRequire.resolve("@lydell/node-pty-linux-x64"), minify);
    assert.doesNotThrow(() => validateRemoteServerBundle(input));
  });
}

test("a bundle without any PTY wrapper is rejected, and pnpm store paths are recognized", () => {
  assert.throws(() => validateRemoteServerBundle({ bundledInputs: ["src/entry-stdio.ts"], source: "" }), /must include the @lydell/u);
  assert.throws(
    () => validateRemoteServerBundle({ bundledInputs: ["../../node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/lib/index.js"], source: "" }),
    /must not include Microsoft node-pty/u,
  );
  assert.doesNotThrow(() =>
    validateRemoteServerBundle({ bundledInputs: ["..\\..\\node_modules\\@lydell\\node-pty-darwin-arm64\\lib\\index.js"], source: "" }),
  );
});

test("the spawn helper is found beside the native module node-pty's loader uses, without node_modules", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-pty-helper-"));
  try {
    const server = join(base, "server");
    await mkdir(server, { recursive: true });
    assert.equal(findNodePtySpawnHelperBeside(server, "darwin", "arm64"), null);
    await mkdir(join(base, "build", "Release"), { recursive: true });
    await writeFile(join(base, "build", "Release", "pty.node"), "");
    assert.equal(findNodePtySpawnHelperBeside(server, "darwin", "arm64"), join(base, "build", "Release", "spawn-helper"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
