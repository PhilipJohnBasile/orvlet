// Regression tests for CLI bundle diet helpers (`barrel-debarrel-plugin.mjs` and
// `createExactPackageDedupePlugin` in `scripts/build.mjs`) and desktop-only module exclusion.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  createBarrelDebarrelPlugin,
  indexSideEffectFreeBarrel,
  rewriteBarrelImports,
} from "../scripts/barrel-debarrel-plugin.mjs";
import { createExactPackageDedupePlugin } from "../scripts/build.mjs";

const CLI_ROOT = resolve(import.meta.dirname, "..");

test("barrel-debarrel rewrites static named imports/exports while preserving line counts and safety boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-debarrel-test-"));
  try {
    const pkgRoot = join(dir, "pkg");
    const srcDir = join(pkgRoot, "src");
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(pkgRoot, "package.json"), JSON.stringify({ name: "@test/pkg", sideEffects: false }));
    const alphaFile = join(srcDir, "alpha.ts");
    const betaFile = join(srcDir, "beta.ts");
    const barrelFile = join(srcDir, "index.ts");
    await writeFile(alphaFile, "export const ALPHA = 1;\nexport const SHARED = 'a';\n");
    await writeFile(betaFile, "export const BETA = 2;\nexport const SHARED = 'b';\n");
    await writeFile(
      barrelFile,
      [
        'export * from "./alpha.js";',
        'export * from "./beta.js";',
        'export { BETA as BETA_ALIAS } from "./beta.js";',
        "export const BARREL_LOCAL = 3;",
      ].join("\n"),
    );

    const exportsMap = indexSideEffectFreeBarrel({ barrelFile, packageRoot: pkgRoot });
    const barrels = new Map([["@test/pkg", { barrelFile, exports: exportsMap }]]);

    const source = [
      "import {",
      "  ALPHA,",
      "  BETA_ALIAS as myBeta,",
      "  SHARED,",
      "  BARREL_LOCAL,",
      '} from "@test/pkg";',
      'import type { ALPHA as AlphaType } from "@test/pkg";',
      'import * as allPkg from "@test/pkg";',
      'export { ALPHA as RE_ALPHA } from "@test/pkg";',
      'const lazy = () => import("@test/pkg");',
      "export { myBeta, SHARED, BARREL_LOCAL, allPkg, lazy };",
    ].join("\n");

    const rewritten = rewriteBarrelImports(source, join(dir, "consumer.ts"), barrels);
    assert.ok(rewritten !== null);
    // Exact newline count preserved so source-map line numbers remain aligned.
    assert.equal(rewritten.split("\n").length, source.split("\n").length);
    assert.match(rewritten, new RegExp(`import \\{ ALPHA \\} from ${JSON.stringify(alphaFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`));
    assert.match(rewritten, new RegExp(`import \\{ BETA as myBeta \\} from ${JSON.stringify(betaFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`));
    // Ambiguous (`SHARED`) and barrel-local (`BARREL_LOCAL`) symbols stay on the barrel specifier.
    assert.match(rewritten, /import \{ SHARED, BARREL_LOCAL \} from "@test\/pkg";/);
    // Type-only, namespace, and dynamic imports are untouched.
    assert.match(rewritten, /import type \{ ALPHA as AlphaType \} from "@test\/pkg";/);
    assert.match(rewritten, /import \* as allPkg from "@test\/pkg";/);
    assert.match(rewritten, /const lazy = \(\) => import\("@test\/pkg"\);/);
    // Re-export rewritten to defining file.
    assert.match(rewritten, new RegExp(`export \\{ ALPHA as RE_ALPHA \\} from ${JSON.stringify(alphaFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`));

    // Refuses packages without sideEffects metadata.
    const unsafeRoot = join(dir, "unsafe");
    await mkdir(unsafeRoot, { recursive: true });
    await writeFile(join(unsafeRoot, "package.json"), JSON.stringify({ name: "@test/unsafe" }));
    await writeFile(join(unsafeRoot, "index.ts"), "export const X = 1;\n");
    assert.throws(
      () => indexSideEffectFreeBarrel({ barrelFile: join(unsafeRoot, "index.ts"), packageRoot: unsafeRoot }),
      /does not declare sideEffects metadata/u,
    );

    // End-to-end esbuild CJS dynamic-import check: unused beta.ts is excluded from bundle.
    const consumer = join(dir, "entry.ts");
    const lazyMod = join(dir, "lazy-mod.ts");
    await writeFile(lazyMod, 'import { ALPHA } from "@test/pkg";\nexport const value = ALPHA;\n');
    await writeFile(consumer, 'export async function run() { return (await import("./lazy-mod.ts")).value; }\n');
    const result = await build({
      entryPoints: [consumer],
      bundle: true,
      format: "cjs",
      platform: "node",
      write: false,
      metafile: true,
      alias: { "@test/pkg": barrelFile },
      plugins: [createBarrelDebarrelPlugin({ barrels: [{ specifier: "@test/pkg", barrelFile, packageRoot: pkgRoot }] })],
    });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.some((entry) => entry.endsWith("alpha.ts")));
    assert.ok(!inputs.some((entry) => entry.endsWith("beta.ts")), `unused sibling beta.ts should be dropped: ${inputs.join(", ")}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createExactPackageDedupePlugin deduplicates identical name@version copies without merging differing versions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dedupe-test-"));
  try {
    const modA = join(dir, "a");
    const modB = join(dir, "b");
    const modC = join(dir, "c");
    const copyA = join(modA, "node_modules", "sample-lib");
    const copyB = join(modB, "node_modules", "sample-lib");
    const copyC = join(modC, "node_modules", "sample-lib");
    await mkdir(copyA, { recursive: true });
    await mkdir(copyB, { recursive: true });
    await mkdir(copyC, { recursive: true });

    await writeFile(join(copyA, "package.json"), JSON.stringify({ name: "sample-lib", version: "1.2.3", main: "index.js" }));
    await writeFile(join(copyA, "index.js"), "exports.tag = 'v1'; exports.token = {};\n");
    await writeFile(join(copyB, "package.json"), JSON.stringify({ name: "sample-lib", version: "1.2.3", main: "index.js" }));
    await writeFile(join(copyB, "index.js"), "exports.tag = 'v1'; exports.token = {};\n");
    await writeFile(join(copyC, "package.json"), JSON.stringify({ name: "sample-lib", version: "2.0.0", main: "index.js" }));
    await writeFile(join(copyC, "index.js"), "exports.tag = 'v2'; exports.token = {};\n");

    await writeFile(join(modA, "index.js"), 'module.exports = require("sample-lib");\n');
    await writeFile(join(modB, "index.js"), 'module.exports = require("sample-lib");\n');
    await writeFile(join(modC, "index.js"), 'module.exports = require("sample-lib");\n');
    const entry = join(dir, "entry.js");
    await writeFile(entry, 'module.exports = { a: require("./a"), b: require("./b"), c: require("./c") };\n');

    const result = await build({
      entryPoints: [entry],
      bundle: true,
      format: "cjs",
      platform: "node",
      write: false,
      metafile: true,
      plugins: [createExactPackageDedupePlugin({ packageNames: ["sample-lib"] })],
    });
    const libInputs = Object.keys(result.metafile.inputs).filter((input) => input.includes("sample-lib"));
    assert.equal(libInputs.length, 2, `expected 1 copy of v1.2.3 + 1 copy of v2.0.0, got: ${libInputs.join(", ")}`);
    const bundleText = result.outputFiles[0]!.text;
    const mod = { exports: {} as Record<string, { tag: string; token: object }> };
    new Function("module", "exports", "require", bundleText)(mod, mod.exports, () => {
      throw new Error("unexpected require");
    });
    assert.equal(mod.exports.a.token, mod.exports.b.token, "identical name@version shares one module instance");
    assert.notEqual(mod.exports.a.token, mod.exports.c.token, "differing major version remains isolated");
    assert.equal(mod.exports.c.tag, "v2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("built dist/orvlet.cjs excludes desktop-only services and workspace barrels", async (t) => {
  const bundlePath = resolve(CLI_ROOT, "dist/orvlet.cjs");
  if (!existsSync(bundlePath)) {
    t.skip("dist/orvlet.cjs has not been built yet");
    return;
  }
  const source = await readFile(bundlePath, "utf8");
  const forbidden = [
    "packages/services/src/learning/mapTiles.ts",
    "packages/services/src/audio-studio/",
    "packages/services/src/game-engine/",
    "packages/services/src/debug-workbench/",
    "packages/services/src/node.ts",
    "packages/shared/src/index.ts",
  ];
  for (const marker of forbidden) {
    assert.equal(source.includes(marker), false, `dist/orvlet.cjs should not bundle ${marker}`);
  }
});
