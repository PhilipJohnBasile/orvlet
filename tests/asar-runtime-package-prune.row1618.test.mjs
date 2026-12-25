// Unit tests of the packaged app.asar node_modules prune (specs/first-release-cleanup-row1618.md).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectRuntimeReferencedPackages,
  desktopDirectRuntimeDependencies,
  listTopLevelPackages,
  planRuntimePackagePrune,
  pruneUnreferencedRuntimePackages,
  runtimePackageClosure,
} from "../packages/desktop/scripts/asar-runtime-package-prune.mjs";

function pkg(root, name, manifest = {}, files = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: name.split("node_modules/").pop(), version: "1.0.0", ...manifest }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

function fixture() {
  const staging = mkdtempSync(join(tmpdir(), "asar-prune-"));
  const nm = join(staging, "node_modules");
  mkdirSync(join(staging, "out/main"), { recursive: true });
  mkdirSync(join(staging, "out/host"), { recursive: true });
  mkdirSync(join(staging, "out/preload"), { recursive: true });
  mkdirSync(join(staging, "out/renderer/assets"), { recursive: true });
  // Runtime bundles: real module loads (require, dynamic import, require.resolve, template import)
  // alongside bare quoted English words ("mermaid", "katex") that must NOT retain dead packages.
  writeFileSync(
    join(staging, "out/main/index.js"),
    'import x from "kept-static";const p=require("kept-require");const label="mermaid";const math="katex";',
  );
  writeFileSync(
    join(staging, "out/host/index.js"),
    'await import("@scope/kept-dynamic");require.resolve("kept-resolve/package.json");await import(`kept-template-${process.arch}`);const anim=`motion-${1}`;',
  );
  writeFileSync(join(staging, "out/preload/index.cjs"), "const z = require('kept-preload');");
  // The renderer names a package as a word (not loadable) and one by an explicit node_modules path.
  writeFileSync(join(staging, "out/renderer/assets/index.js"), 'const words=["renderer-only-word"];fetch("../../node_modules/renderer-path/data.bin");');
  pkg(nm, "kept-static", { dependencies: { "dep-a": "1" } });
  pkg(nm, "dep-a", { optionalDependencies: { "dep-optional": "1" }, peerDependencies: { "dep-peer": "1" } });
  pkg(nm, "dep-optional");
  pkg(nm, "dep-peer");
  pkg(nm, "kept-require", { dependencies: { "nested-dep": "1" } });
  // The nested copy wins for kept-require; its own dependency resolves to the top-level package.
  pkg(nm, "kept-require/node_modules/nested-dep", { dependencies: { "top-of-nested": "1" } });
  pkg(nm, "nested-dep");
  pkg(nm, "top-of-nested");
  pkg(nm, "@scope/kept-dynamic");
  pkg(nm, "kept-resolve");
  pkg(nm, "kept-template-arm64");
  pkg(nm, "kept-preload");
  pkg(nm, "renderer-path");
  pkg(nm, "renderer-only-word", {}, { "big.js": "x".repeat(4096) });
  pkg(nm, "mermaid", {}, { "bundle.js": "m".repeat(2048) });
  pkg(nm, "katex");
  pkg(nm, "motion-dom");
  pkg(nm, "@scope/unreferenced");
  pkg(nm, "always-kept", { dependencies: { "always-dep": "1" } });
  pkg(nm, "always-dep");
  pkg(nm, "orphan");
  mkdirSync(join(nm, ".bin"), { recursive: true });
  return staging;
}

test("listTopLevelPackages lists scoped and unscoped packages and skips dot entries", () => {
  const staging = fixture();
  try {
    const names = listTopLevelPackages(join(staging, "node_modules")).map((entry) => entry.name).sort();
    assert.ok(names.includes("@scope/kept-dynamic") && names.includes("orphan"));
    assert.ok(!names.includes(".bin"));
    assert.deepEqual(listTopLevelPackages(join(staging, "missing")), []);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test("collectRuntimeReferencedPackages counts real module loads outside the renderer and node_modules paths everywhere", () => {
  const staging = fixture();
  try {
    const installed = new Set(listTopLevelPackages(join(staging, "node_modules")).map((entry) => entry.name));
    const referenced = collectRuntimeReferencedPackages(staging, installed);
    assert.deepEqual([...referenced.keys()].sort(), [
      "@scope/kept-dynamic",
      "kept-preload",
      "kept-require",
      "kept-resolve",
      "kept-static",
      "kept-template-arm64",
      "renderer-path",
    ]);
    assert.equal(referenced.has("renderer-only-word"), false, "a renderer word is not a module load");
    assert.equal(referenced.has("mermaid"), false, "bare quoted words in main/host are not module loads");
    assert.equal(referenced.has("katex"), false, "bare quoted words in main/host are not module loads");
    assert.equal(referenced.has("motion-dom"), false, "non-import template literals are not module loads");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test("runtimePackageClosure follows dependencies, optional and peer dependencies with Node lookup order", () => {
  const staging = fixture();
  try {
    const closure = [...runtimePackageClosure(staging, ["kept-static", "kept-require", "missing-seed"])]
      .map((dir) => dir.slice(staging.length + 1))
      .sort();
    assert.deepEqual(closure, [
      "node_modules/dep-a",
      "node_modules/dep-optional",
      "node_modules/dep-peer",
      "node_modules/kept-require",
      "node_modules/kept-require/node_modules/nested-dep",
      "node_modules/kept-static",
      "node_modules/top-of-nested",
    ]);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test("planRuntimePackagePrune keeps the referenced closure and alwaysKeep, and removes the rest largest first", () => {
  const staging = fixture();
  try {
    const plan = planRuntimePackagePrune(staging, { alwaysKeep: ["always-kept", "not-installed"] });
    // The top-level nested-dep is shadowed by kept-require's own copy, so nothing loads it.
    assert.deepEqual(plan.remove.map((entry) => entry.name).sort(), [
      "@scope/unreferenced",
      "katex",
      "mermaid",
      "motion-dom",
      "nested-dep",
      "orphan",
      "renderer-only-word",
    ]);
    assert.equal(plan.remove[0].name, "renderer-only-word", "largest first");
    assert.ok(plan.remove[0].bytes >= 4096, "sizes are measured");
    for (const name of ["always-kept", "always-dep", "kept-template-arm64", "kept-static", "dep-a", "top-of-nested", "renderer-path"]) {
      assert.ok(plan.keep.includes(name), `${name} is kept`);
    }
    assert.ok(!plan.seeds.includes("not-installed"));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test("pruneUnreferencedRuntimePackages deletes only the planned packages and empty scopes; the env flag skips it", () => {
  const staging = fixture();
  try {
    const skipped = pruneUnreferencedRuntimePackages(staging, { env: { ORVLET_KEEP_UNREFERENCED_ASAR_PACKAGES: "1" } });
    assert.equal(skipped.skipped, true);
    assert.ok(existsSync(join(staging, "node_modules/orphan")));
    rmSync(join(staging, "node_modules/@scope/kept-dynamic"), { recursive: true });
    writeFileSync(join(staging, "out/host/index.js"), "");
    const receipt = pruneUnreferencedRuntimePackages(staging, { alwaysKeep: ["always-kept"], env: {} });
    assert.ok(receipt.removedBytes > 0);
    assert.equal(existsSync(join(staging, "node_modules/orphan")), false);
    assert.equal(existsSync(join(staging, "node_modules/@scope")), false, "the emptied scope directory is removed");
    assert.ok(existsSync(join(staging, "node_modules/always-dep")));
    assert.ok(existsSync(join(staging, "node_modules/kept-require/node_modules/nested-dep")));
    assert.ok(existsSync(join(staging, "node_modules/.bin")), "dot entries are untouched");
    assert.ok(existsSync(join(staging, "out/main/index.js")), "bundles are untouched");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test("desktopDirectRuntimeDependencies keeps registry dependencies and drops workspace packages", () => {
  assert.deepEqual(
    desktopDirectRuntimeDependencies({ dependencies: { "@orvlet/ui": "workspace:*", "node-pty": "^1.0.0", ssh2: "^1.16.0" }, devDependencies: { vite: "1" } }),
    ["node-pty", "ssh2"],
  );
  assert.deepEqual(desktopDirectRuntimeDependencies(undefined), []);
});
