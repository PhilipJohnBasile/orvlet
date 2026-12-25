// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sea-build-preflight.row995.test.ts
// SEA build preconditions (specs/cli-self-update.md, "Test builds"). Regression for the row-995
// verifier finding: a build under a Node without recorded license provenance failed only after
// staging, and a missing root-workspace dist (e.g. @orvlet/model-option-map) told the builder to
// run a `pnpm build` that does not build it.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  assertSeaNodeProvenance,
  missingWorkspaceDistMessage,
  readPinnedCliNodeVersion,
} from "../scripts/sea-build-preflight.mjs";
import { resolveRuntimePackageDirectory } from "../scripts/sea-runtime-package-resolution.mjs";
import { collectSeaTuiAssets } from "../scripts/sea-tui-assets.mjs";

const repositoryRoot = resolve(import.meta.dirname, "../../../../..");

test("the pinned SEA Node meets the standalone CLI minimum and has recorded license provenance", async () => {
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "apps/orvlet-cli/package.json"), "utf8"));
  const pinned = await readPinnedCliNodeVersion(repositoryRoot);
  assert.equal(pinned, manifest.orvlet.seaNodeVersion);
  assert.equal(manifest.engines.node, ">=26.12.0");
  assert.equal(pinned, "26.12.0");
  await assertSeaNodeProvenance({ nodeVersion: pinned, repositoryRoot });
  await assertSeaNodeProvenance({ nodeVersion: `v${pinned}`, repositoryRoot });
});

test("a Node version without license provenance is refused and the pinned version is named", async () => {
  const pinned = await readPinnedCliNodeVersion(repositoryRoot);
  await assert.rejects(
    assertSeaNodeProvenance({ nodeVersion: "99.0.0", repositoryRoot }),
    (error: Error) => {
      assert.match(error.message, /Node 99\.0\.0 has no license provenance in third-party\/runtime\/sources\.json/);
      assert.ok(error.message.includes(`pinned Node ${pinned}`), error.message);
      return true;
    },
  );
});

test("the preflight never records provenance itself", async () => {
  const sourcesPath = join(repositoryRoot, "third-party/runtime/sources.json");
  const before = await readFile(sourcesPath, "utf8");
  await assert.rejects(assertSeaNodeProvenance({ nodeVersion: "99.0.0", repositoryRoot }));
  assert.equal(await readFile(sourcesPath, "utf8"), before);
});

test("an unpinned or missing engines.node is reported, not guessed", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sea-preflight-"));
  try {
    await mkdir(join(root, "apps/orvlet-cli"), { recursive: true });
    await writeFile(join(root, "apps/orvlet-cli/package.json"), JSON.stringify({ engines: { node: ">=26.12.0" } }));
    await assert.rejects(readPinnedCliNodeVersion(root), /must pin one exact orvlet\.seaNodeVersion/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const resolveIn = (root: string, packageName: string, directory: string) =>
  resolveRuntimePackageDirectory({
    fromDirectory: root,
    packageName,
    root,
    workspacePackageDirectories: new Map([[packageName, directory]]),
  });

test("a workspace package without dist names the command that emits it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sea-preflight-"));
  try {
    // A package with its own build script (@orvlet/model-option-map) is built with pnpm --filter.
    const withScript = join(root, "packages/model-option-map");
    await mkdir(join(withScript, "src"), { recursive: true });
    await writeFile(
      join(withScript, "package.json"),
      JSON.stringify({ name: "@orvlet/model-option-map", scripts: { build: "tsc" } }),
    );
    // A root package without one (@orvlet/shared) is emitted by the tsc -b project build.
    const withoutScript = join(root, "packages/shared");
    await mkdir(join(withoutScript, "src"), { recursive: true });
    await writeFile(join(withoutScript, "package.json"), JSON.stringify({ name: "@orvlet/shared" }));

    await assert.rejects(resolveIn(root, "@orvlet/model-option-map", withScript), (error: Error) => {
      assert.equal(
        error.message,
        "Missing @orvlet/model-option-map dist files. Run `pnpm --filter @orvlet/model-option-map build` before `pnpm sea`.",
      );
      return true;
    });
    assert.equal(
      await missingWorkspaceDistMessage({ packageName: "@orvlet/shared", directory: withoutScript, repositoryRoot: root }),
      "Missing @orvlet/shared dist files. Run `pnpm exec tsc -b packages/shared` before `pnpm sea`.",
    );
    // In the real checkout the default root is the repository root.
    assert.equal(
      await missingWorkspaceDistMessage({ packageName: "@orvlet/shared", directory: join(repositoryRoot, "packages/shared") }),
      "Missing @orvlet/shared dist files. Run `pnpm exec tsc -b packages/shared` before `pnpm sea`.",
    );

    await mkdir(join(withScript, "dist"), { recursive: true });
    await writeFile(join(withScript, "dist/index.js"), "export {};\n");
    assert.equal(await resolveIn(root, "@orvlet/model-option-map", withScript), withScript);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SEA stages root compatibility entries and verifies the requested unsafe-pointer prebuild", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "orvlet-sea-compat-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const root = join(repo, "apps/orvlet-cli");
  const stagingDirectory = join(repo, "staging");
  const pointer = join(repo, "packages/compat-unsafe-pointer");
  const semaphore = join(repo, "packages/compat-semaphore");
  const makeFile = async (path: string, content: string) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  };
  const packageAt = async (directory: string, name: string, manifest = {}) => {
    await makeFile(join(directory, "package.json"), JSON.stringify({ name, main: "index.js", ...manifest }));
    await writeFile(join(directory, "index.js"), "module.exports = {};\n");
  };
  const tui = join(root, "packages/tui");
  await packageAt(tui, "@orvlet/tui", { main: "dist/index.js", dependencies: { semaphore: "*" } });
  await makeFile(join(tui, "dist/index.js"), "export {};\n");
  await packageAt(pointer, "unsafe-pointer");
  await packageAt(semaphore, "semaphore");
  const packages = ["react", "react-devtools-core", "ws", "@mbears/opentui-react", "@mbears/opentui-core-darwin-arm64"];
  for (const name of packages) await packageAt(join(root, "node_modules", name), name);
  await packageAt(join(root, "node_modules/@mbears/opentui-core"), "@mbears/opentui-core", {
    optionalDependencies: { "unsafe-pointer": "*" },
  });

  const collect = () => collectSeaTuiAssets({ root, stagingDirectory, target: "darwin-arm64" });
  await makeFile(join(pointer, "prebuilds/darwin-x64/unsafe_pointer.node"), "other target");
  await assert.rejects(collect(), /Missing unsafe-pointer prebuild for darwin-arm64/u);
  await makeFile(join(pointer, "prebuilds/darwin-arm64/unsafe_pointer.node"), "this target");
  const { manifest } = await collect();
  const files = manifest.files.map((file: { path: string }) => file.path);
  assert.ok(files.includes("node_modules/unsafe-pointer/index.js"));
  assert.ok(files.includes("node_modules/semaphore/index.js"));
  assert.ok(files.includes("node_modules/unsafe-pointer/prebuilds/darwin-arm64/unsafe_pointer.node"));
  assert.ok(!files.some((path: string) => path.includes("darwin-x64")));

  const compile = (buildPointer: (options: { packageRoot: string; target: string }) => Promise<string>) =>
    collectSeaTuiAssets({ root, stagingDirectory, target: "darwin-arm64", buildPointer });
  const staged = await compile(async ({ packageRoot, target }) => {
    assert.equal(packageRoot, pointer);
    assert.equal(target, "darwin-arm64");
    const output = join(stagingDirectory, "native", target, "unsafe_pointer.node");
    await makeFile(output, "compiled from source");
    return output;
  });
  const native = "node_modules/unsafe-pointer/prebuilds/darwin-arm64/unsafe_pointer.node";
  assert.deepEqual(staged.manifest.files.map((file: { path: string }) => file.path)
    .filter((path: string) => path.endsWith(".node")), [native]);
  assert.equal(await readFile(staged.assets["orvlet-tui-runtime/" + native], "utf8"), "compiled from source");
  await assert.rejects(compile(async () => { throw new Error("compiler unavailable"); }), /compiler unavailable/u);
  await assert.rejects(compile(async () => join(stagingDirectory, "unsafe_pointer.glibc.node")), /Unexpected unsafe-pointer/u);
  assert.equal(await readFile(join(pointer, "prebuilds/darwin-arm64/unsafe_pointer.node"), "utf8"), "this target");
});
