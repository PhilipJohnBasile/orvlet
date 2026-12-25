// Run with: node --import tsx --test packages/desktop/test/hostBootstrapBuildLayout.test.ts
// The forked Host path stays out/host/index.js; it is the compile-cache bootstrap, which imports the
// Host built as out/host/hostMain.js (specs/standalone-desktop.md, "Local Host compile cache").
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("tsup maps host/index to the bootstrap and host/hostMain to the Host entry", async () => {
  const config = await read("../tsup.config.ts");
  assert.match(config, /"host\/index": "src\/host\/bootstrap\.ts"/);
  assert.match(config, /"host\/hostMain": "src\/host\/index\.ts"/);
  const runtimeEnv = await read("../src/main/desktopRuntimeEnv.ts");
  assert.match(runtimeEnv, /hostModulePath = join\(import\.meta\.dirname, "\.\.\/host\/index\.js"\)/);
});

test("the bootstrap imports the Host dynamically and keeps its static imports minimal", async () => {
  const source = await read("../src/host/bootstrap.ts");
  assert.match(source, /importHost: \(\) => import\("\.\/index\.js"\)/);
  const staticImports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  assert.deepEqual(staticImports.sort(), [
    "./hostCompileCache.js",
    "@orvlet/services/paths",
    "@orvlet/shared/version",
    "node:fs/promises",
    "node:module",
  ]);
  const helper = await read("../src/host/hostCompileCache.ts");
  const helperImports = [...helper.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  assert.ok(helperImports.every((name) => name!.startsWith("node:")), helperImports.join(","));
  assert.doesNotMatch(helper + source, /\b(readFileSync|writeFileSync|mkdirSync|readdirSync|rmSync|existsSync)\b/);
});

test("the desktop Host ships a separate Node entry for agent document sidecars", async () => {
  const config = await read("../tsup.config.ts");
  assert.ok(config.includes("...documentWorkerBuild"));
  assert.ok(config.includes('[resolve("../services/src/document-extraction/extract.ts"), "documents/documentExtractionWorker.js"]'));
});
