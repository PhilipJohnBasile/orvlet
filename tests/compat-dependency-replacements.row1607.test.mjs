// Run with: node --test tests/compat-dependency-replacements.row1607.test.mjs
// In-repo replacements for npm packages (specs/release-provenance-sbom.md, "In-repo replacements";
// specs/native-dependency-diet-and-license-reduction.md): workspace compat overrides resolve to
// first-party Orvlet code and all replaced packages are gone from the lockfile, notice overrides,
// inventory, and strict review list.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const json = async (file) => JSON.parse(await readFile(path.join(ROOT, file), "utf8"));

test("the root manifest overrides compat packages with first-party Apache-2.0 workspace packages", async () => {
  const manifest = await json("package.json");
  assert.equal(manifest.pnpm.overrides.boolbase, "file:./packages/compat-boolbase");
  assert.equal(manifest.pnpm.overrides.semaphore, "file:./packages/compat-semaphore");
  assert.equal(manifest.pnpm.overrides["unsafe-pointer"], "file:./packages/compat-unsafe-pointer");
  assert.equal(
    manifest.pnpm.overrides["react-remove-scroll-bar"],
    "file:./packages/compat-react-remove-scroll-bar",
  );
  for (const dir of [
    "packages/compat-boolbase",
    "packages/compat-semaphore",
    "packages/compat-unsafe-pointer",
    "packages/compat-react-remove-scroll-bar",
  ]) {
    const pkg = await json(`${dir}/package.json`);
    assert.equal(pkg.license, "Apache-2.0");
    assert.equal(pkg.private, true);
    assert.match(pkg.version, /-orvlet\.\d+$/);
  }
});

test("dependents load the first-party in-repo compat replacements", async () => {
  for (const [dependent, name] of [
    ["http-mitm-proxy", "semaphore"],
    ["react-remove-scroll", "react-remove-scroll-bar"],
  ]) {
    const resolved = createRequire(path.join(ROOT, "node_modules", dependent, "package.json")).resolve(
      `${name}/package.json`,
    );
    assert.equal(resolved.startsWith(ROOT + path.sep), true, `${dependent} -> ${name} resolved outside the checkout`);
    const pkg = JSON.parse(await readFile(resolved, "utf8"));
    assert.match(pkg.version, /-orvlet\.\d+$/, `${dependent} -> ${name} resolved to ${resolved}`);
  }
});

test("boolbase: identity functions remain intact", () => {
  const boolbase = require("../packages/compat-boolbase/index.js");
  assert.deepEqual(Object.keys(boolbase).sort(), ["falseFunc", "trueFunc"]);
  assert.equal(boolbase.trueFunc(), true);
  assert.equal(boolbase.falseFunc({ any: "element" }), false);
  assert.equal(require("../packages/compat-boolbase/index.js").trueFunc, boolbase.trueFunc);
});

test("react-remove-scroll-bar compat exports required constants and zeroGap", () => {
  const rrsb = require("../packages/compat-react-remove-scroll-bar/index.cjs");
  assert.equal(rrsb.zeroRightClassName, "right-scroll-bar-position");
  assert.equal(rrsb.fullWidthClassName, "width-before-scroll-bar");
  assert.equal(rrsb.noScrollbarsClassName, "with-scroll-bars-hidden");
  assert.equal(rrsb.removedBarSizeVariable, "--removed-body-scroll-bar-size");
  assert.deepEqual(rrsb.getGapWidth(), { left: 0, top: 0, right: 0, gap: 0 });
  assert.equal(typeof rrsb.RemoveScrollBar, "function");
});

test("semaphore: take/leave in arrival order, as http-mitm-proxy uses it per wildcard host", async () => {
  const createSemaphore = require("../packages/compat-semaphore/index.js");
  const sem = createSemaphore(1);
  const order = [];
  sem.take(() => order.push("first"));
  sem.take(() => order.push("second"));
  sem.take(() => order.push("third"));
  assert.deepEqual(order, ["first"]);
  assert.equal(sem.current, 1);
  await new Promise((resolve) => process.nextTick(resolve));
  sem.leave();
  assert.deepEqual(order, ["first", "second"]);
  sem.leave();
  sem.leave();
  assert.deepEqual(order, ["first", "second", "third"]);
  assert.equal(sem.current, 0);
  assert.throws(() => sem.leave(), /more times than take/);
});

test("replaced packages across row 1607 and Tiers 1-5 are absent from lockfile, overrides, inventory, and review list", async () => {
  const lock = await readFile(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
  for (const removed of [
    "'@hono/node-ws@",
    "ansi-to-react@",
    "anser@",
    "escape-carriage@",
    "boolbase@1.0.0",
    "semaphore@1.1.0",
    "jimp@",
    "proxy-agent@8.",
    "quickjs-wasi@",
    "cheerio@",
    "ripgrep@0.3.1",
    "react-remove-scroll-bar@2.3.8",
    "streamdown@",
    "recharts@",
    "'@xyflow/react@",
    "katex@",
    "mermaid@",
    "'@napi-rs/canvas@",
  ]) {
    assert.equal(lock.includes(`\n  ${removed}`), false, `${removed} still locked`);
  }
  const overrides = await json("third-party/npm-overrides.json");
  const archive = await json("third-party/replaced-dependencies.json");
  const replacedPkgs = archive.packages.map((r) => r.package);
  assert.ok(replacedPkgs.length >= 26);
  assert.deepEqual(overrides.filter((r) => replacedPkgs.includes(r.package)), []);

  const inventory = await json("third-party/inventory.json");
  const names = inventory.packages.map((p) => `${p.name}@${p.version}`);
  for (const name of replacedPkgs) {
    assert.equal(names.includes(name), false, `${name} still inventoried`);
  }
  assert.deepEqual(inventory.embedded ?? [], []);
  assert.deepEqual(inventory.reviewRequired ?? [], []);
});
