import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  lstatSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { collectRuntimeModuleClosureEntries } from "../packages/desktop/scripts/runtime-dependency-closure.mjs";
import { materializeRuntimeModuleClosure } from "../packages/desktop/scripts/runtime-module-materialization.mjs";
const output = process.env.ORVLET_RUNTIME_CLOSURE_TEST_OUTPUT || tmpdir();
const workspace = resolve(import.meta.dirname, "..");
function fixture() {
  return mkdtempSync(resolve(output, "control-"));
}
function pkg(root, name, version, dependencies = {}, optionalDependencies = {}) {
  const directory = resolve(root, "node_modules", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "package.json"),
    JSON.stringify({ name, version, main: "index.js", dependencies, optionalDependencies }),
  );
  writeFileSync(resolve(directory, "index.js"), `module.exports=${JSON.stringify(version)};`);
  writeFileSync(resolve(directory, "LICENSE"), `License of ${name}@${version}`);
  return directory;
}
function stage(root) {
  const dir = resolve(root, "stage");
  mkdirSync(dir);
  return dir;
}
test("missing required seed/transitive dependencies fail; optional absence is explicit", () => {
  const root = fixture();
  assert.throws(() => collectRuntimeModuleClosureEntries(["absent"], [root]), /Missing required/u);
  pkg(root, "parent", "1", { missing: "1" });
  assert.throws(() => collectRuntimeModuleClosureEntries(["parent"], [root]), /Missing required/u);
  const optionalRoot = fixture();
  pkg(optionalRoot, "parent", "1", {}, { absent: "1" });
  const result = materializeRuntimeModuleClosure(
    stage(optionalRoot),
    collectRuntimeModuleClosureEntries(["parent"], [optionalRoot]),
  );
  assert.deepEqual(result.optionalMissing, ["absent"]);
});
test("an installed peer stays beside its parent instead of a different top-level copy", () => {
  const root = fixture();
  pkg(root, "zod", "4");
  const parent = pkg(root, "parent", "1");
  writeFileSync(
    resolve(parent, "package.json"),
    JSON.stringify({ name: "parent", version: "1", main: "index.js", peerDependencies: { zod: "3" } }),
  );
  pkg(parent, "zod", "3");
  const target = stage(root);
  const result = materializeRuntimeModuleClosure(
    target,
    collectRuntimeModuleClosureEntries(["parent"], [root]),
  );
  assert.equal(result.optionalMissing.length, 0);
  assert.equal(createRequire(resolve(target, "node_modules/parent/package.json"))("zod"), "3");
  assert.equal(createRequire(resolve(target, "probe.js"))("zod"), "4");
});
test("a missing peer is optional and does not fail packaging", () => {
  const root = fixture();
  const parent = pkg(root, "parent", "1");
  writeFileSync(
    resolve(parent, "package.json"),
    JSON.stringify({ name: "parent", version: "1", main: "index.js", peerDependencies: { zod: "3" } }),
  );
  const result = materializeRuntimeModuleClosure(
    stage(root),
    collectRuntimeModuleClosureEntries(["parent"], [root]),
  );
  assert.deepEqual(result.optionalMissing, ["zod"]);
});
test("parent-specific versions remain independently resolvable and preserve licenses", () => {
  const root = fixture();
  const a = pkg(root, "a", "1", { dep: "1" });
  const b = pkg(root, "b", "1", { dep: "2" });
  pkg(a, "dep", "1");
  pkg(b, "dep", "2");
  const target = stage(root);
  materializeRuntimeModuleClosure(target, collectRuntimeModuleClosureEntries(["a", "b"], [root]));
  assert.equal(createRequire(resolve(target, "node_modules/a/package.json"))("dep"), "1");
  assert.equal(createRequire(resolve(target, "node_modules/b/package.json"))("dep"), "2");
  assert.equal(
    readFileSync(resolve(target, "node_modules/a/node_modules/dep/LICENSE"), "utf8"),
    "License of dep@1",
  );
});
test("content and placement parent escapes fail rather than dereference arbitrary input", () => {
  const root = fixture();
  const a = pkg(root, "a", "1");
  writeFileSync(resolve(root, "outside"), "private");
  symlinkSync(resolve(root, "outside"), resolve(a, "escape"));
  assert.throws(
    () =>
      materializeRuntimeModuleClosure(
        stage(root),
        collectRuntimeModuleClosureEntries(["a"], [root]),
      ),
    /escapes declared input/u,
  );
  const scoped = fixture();
  pkg(scoped, "@scope/a", "1");
  const target = stage(scoped);
  mkdirSync(resolve(target, "node_modules"));
  symlinkSync(root, resolve(target, "node_modules/@scope"));
  assert.throws(
    () =>
      materializeRuntimeModuleClosure(
        target,
        collectRuntimeModuleClosureEntries(["@scope/a"], [scoped]),
      ),
    /parent is a link/u,
  );
});
test("actual failed asn1 archive link is replaced with declared package closure and survives tiny ASAR", async () => {
  const require = createRequire(import.meta.url);
  const asar = require("@electron/asar");
  // Exact link recorded in the retained failed V29 archive; no dependency on that private artifact.
  const actual = { link: "node_modules/Users/testuser/git/Orvlet/node_modules/asn1" };
  const root = fixture();
  const target = stage(root);
  mkdirSync(resolve(target, "node_modules"));
  symlinkSync(resolve(target, actual.link), resolve(target, "node_modules/asn1"));
  assert.equal(lstatSync(resolve(target, "node_modules/asn1")).isSymbolicLink(), true);
  const entries = collectRuntimeModuleClosureEntries(["asn1"], [workspace]);
  materializeRuntimeModuleClosure(target, entries);
  assert.equal(lstatSync(resolve(target, "node_modules/asn1")).isDirectory(), true);
  assert.equal(typeof createRequire(resolve(target, "probe.js"))("asn1").Ber.Reader, "function");
  const archive = resolve(root, "tiny.asar");
  await asar.createPackage(target, archive);
  assert.equal(asar.statFile(archive, "node_modules/asn1", false).link, undefined);
  assert.ok(asar.extractFile(archive, "node_modules/asn1/package.json").length > 0);
  const extracted = resolve(root, "roundtrip");
  asar.extractAll(archive, extracted);
  assert.equal(typeof createRequire(resolve(extracted, "probe.js"))("asn1").Ber.Reader, "function");
  assert.equal(
    readFileSync(resolve(extracted, "node_modules/asn1/LICENSE"), "utf8"),
    readFileSync(
      resolve(entries.find((entry) => entry.moduleName === "asn1").sourceModulePath, "LICENSE"),
      "utf8",
    ),
  );
});
test("declared cycles reuse visible ancestor placements and contained links become files", () => {
  const root = fixture();
  const a = pkg(root, "a", "1", { b: "1" });
  pkg(root, "b", "1", { a: "1" });
  symlinkSync(resolve(a, "LICENSE"), resolve(a, "NOTICE"));
  const target = stage(root);
  const entries = collectRuntimeModuleClosureEntries(["a", "b"], [root]);
  assert.equal(entries.length, 2);
  materializeRuntimeModuleClosure(target, entries);
  assert.equal(lstatSync(resolve(target, "node_modules/a/NOTICE")).isFile(), true);
  assert.equal(createRequire(resolve(target, "node_modules/b/package.json"))("a"), "1");
});
