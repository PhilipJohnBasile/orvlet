// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/lazy-typescript-plugin.test.ts
// The CLI bundle carries the TypeScript compiler in a comment and compiles it on first use
// (specs/cli-startup-performance.md).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { createBarrelDebarrelPlugin } from "../scripts/barrel-debarrel-plugin.mjs";
import {
  createLazyTypeScriptPlugin,
  decodeEmbeddedSource,
  embedLazyTypeScriptSources,
  encodeEmbeddedSource,
} from "../scripts/lazy-typescript-plugin.mjs";

const dynamicWorkflowDirectory = resolve(import.meta.dirname, "../../dynamic-workflow");
const typescriptPath = createRequire(join(dynamicWorkflowDirectory, "package.json")).resolve("typescript");

test("the comment encoding round-trips and leaves only printable ASCII without comment terminators", () => {
  const source = "a % b */ c\nd\r\n eé\u{1f600}%25 %2F %u0041\t";
  const encoded = encodeEmbeddedSource(source);
  assert.equal(decodeEmbeddedSource(encoded), source);
  assert.equal(encoded.includes("*/"), false);
  assert.match(encoded, /^[\t\x20-\x7e]*$/);
});

test("a stable module name cannot hide two different compiler files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "orvlet-two-compilers-"));
  try {
    for (const name of ["first", "second"]) {
      const root = join(directory, name);
      const compiler = join(root, "node_modules/typescript");
      mkdirSync(compiler, { recursive: true });
      writeFileSync(join(compiler, "index.js"), `module.exports = { version: "${name}" };`);
      writeFileSync(join(root, "entry.js"), 'console.log(require("typescript").version);');
    }
    const { plugin } = createLazyTypeScriptPlugin();
    await assert.rejects(build({
      bundle: true,
      stdin: { contents: 'require("./first/entry"); require("./second/entry");', resolveDir: directory },
      logLevel: "silent",
      platform: "node",
      plugins: [plugin],
      write: false,
    }), /a second copy resolved/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const minify of [false, true]) {
  test(`a bundle ${minify ? "(minified) " : ""}loads TypeScript only on first use, from the comment or the file`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "orvlet-lazy-ts-"));
    try {
      const entry = join(directory, "entry.mjs");
      writeFileSync(
        entry,
        [
          'import ts from "typescript";',
          'if (process.argv[2] === "use") {',
          '  const out = ts.transpileModule("const x: number = 1;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } });',
          '  process.stdout.write(JSON.stringify({ version: ts.version, out: out.outputText.trim(), kind: ts.SyntaxKind.Identifier, keys: Object.keys(ts).length > 100 }));',
          '} else { process.stdout.write("idle"); }',
        ].join("\n"),
      );
      const lazy = createLazyTypeScriptPlugin({ minify });
      const outfile = join(directory, "out.cjs");
      await build({
        bundle: true,
        entryPoints: [entry],
        format: "cjs",
        legalComments: "none",
        logLevel: "silent",
        minify,
        nodePaths: [join(dynamicWorkflowDirectory, "node_modules")],
        outfile,
        platform: "node",
        plugins: [createBarrelDebarrelPlugin({ barrels: [] }), lazy.plugin],
        target: "node24",
      });
      writeFileSync(outfile, embedLazyTypeScriptSources(readFileSync(outfile, "utf8"), lazy.sources));
      const bundle = readFileSync(outfile, "utf8");
      for (const compilerPath of lazy.sources.keys()) {
        assert.equal(bundle.includes(compilerPath), false, "the bundled compiler name must be portable");
      }
      const payload = /\/\*ORVLET-EMBEDDED-TYPESCRIPT\[[^]*?\]ORVLET-EMBEDDED-TYPESCRIPT\*\//g;
      assert.equal(bundle.match(payload)?.length, 1);
      assert.equal(bundle.replace(payload, "").includes("createSourceFile"), false);
      assert.match(bundle, /^[\t\n\x20-\x7e]*$/);

      assert.equal(execFileSync(process.execPath, [outfile], { encoding: "utf8" }), "idle");
      const real = createRequire(import.meta.url)(typescriptPath) as typeof import("typescript");
      const expected = {
        version: real.version,
        out: "const x = 1;",
        kind: real.SyntaxKind.Identifier,
        keys: true,
      };
      assert.deepEqual(JSON.parse(execFileSync(process.execPath, [outfile, "use"], { encoding: "utf8" })), expected);

      // A bytecode-style load has no function source text; the payload is read from the bundle file.
      const loader = join(directory, "no-source.cjs");
      writeFileSync(
        loader,
        `const original = Function.prototype.toString;
Function.prototype.toString = function () { return " ".repeat(original.call(this).length); };
require(${JSON.stringify(outfile)});`,
      );
      assert.deepEqual(JSON.parse(execFileSync(process.execPath, [loader, "use"], { encoding: "utf8" })), expected);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
