// Deterministic checker subprocess fixtures exercise real filesystem staging and save admission.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {encodeOfld, saveEngineLevel} from "../src/game-studio/engineEditor.ts";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const model = (kind: number, x: number) => ({length: 1200, bodies: [{kind, x, y: 0, z: -600, radius: 7, spin: 0}]});
const design = {title: "Save fixture", summary: "Save isolation", language: "cpp" as const,
  kind: "flight-3d" as const, binary: "checker", targetFps: 60, features: [], tokens: {}, rationale: "Checker fixture"};
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function exists(path: string) { return readFile(path).then(() => true, () => false); }
async function waitForFile(path: string) {
  for (let i = 0; i < 500; i++) { if (await exists(path)) return; await pause(10); }
  throw new Error(`Checker did not reach ${path}`);
}
async function fixture(t: {after(fn: () => Promise<void>): void}) {
  const root = await mkdtemp(join(tmpdir(), "editor-save-2877-"));
  await mkdir(join(root, "assets")); await mkdir(join(root, "build"));
  await writeFile(join(root, "engine-design.json"), JSON.stringify(design));
  // The first valid input waits after reading its bytes. Later inputs reveal overlapping checkers.
  assert.doesNotMatch(process.execPath, /\s/u);
  await writeFile(join(root, "build/checker"), `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const root = path.dirname(path.dirname(__filename)); const bytes = fs.readFileSync(process.argv[3]);
const kind = bytes[16], x = bytes.readFloatLE(20); const first = kind === 1 && x === 1;
fs.writeFileSync(path.join(root, first ? 'first-read' : 'second-read'), 'read');
if (first) {
  const limit = Date.now() + 5000;
  while (!fs.existsSync(path.join(root, 'release')) && Date.now() < limit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (!fs.existsSync(path.join(root, 'release'))) process.exit(3);
}
if (kind !== 1 && kind !== 2) { console.error('invalid body kind'); process.exit(2); }
console.log(JSON.stringify({ok:true, hash:crypto.createHash('sha256').update(bytes).digest('hex')}));
`, {mode: 0o700});
  const target = join(root, "assets/field-1.fld");
  await writeFile(target, encodeOfld(model(1, 0)));
  t.after(async () => { await writeFile(join(root, "release"), "release").catch(() => {}); await rm(root, {recursive: true, force: true}); });
  return {root, target, release: () => writeFile(join(root, "release"), "release")};
}

for (const invalid of [false, true]) {
  test(`overlapping ${invalid ? "valid/invalid" : "distinct valid"} saves commit only their checked bytes`, async t => {
    const f = await fixture(t);
    const firstModel = model(1, 1), secondModel = model(invalid ? 9 : 2, 2);
    const first = saveEngineLevel(f.root, design, firstModel);
    await waitForFile(join(f.root, "first-read"));
    const second = saveEngineLevel(f.root, design, secondModel);
    // Attach failure handlers before releasing the first checker, including on the old implementation.
    const settled = Promise.allSettled([first, second]);
    let overlapped = false;
    try {
      await pause(150);
      overlapped = await exists(join(f.root, "second-read"));
    } finally { await f.release(); }
    const results = await settled;
    assert.equal(overlapped, false, "Same-target checks are admitted in submission order");
    assert.equal(results[0]!.status, "fulfilled");
    if (results[0]!.status === "fulfilled") assert.equal(results[0].value.hash, digest(encodeOfld(firstModel)));
    assert.equal(results[1]!.status, invalid ? "rejected" : "fulfilled");
    if (results[1]!.status === "fulfilled") assert.equal(results[1].value.hash, digest(encodeOfld(secondModel)));
    assert.deepEqual(await readFile(f.target), encodeOfld(invalid ? firstModel : secondModel));
    assert.deepEqual((await readdir(join(f.root, "assets"))).filter(name => name.includes(".check")), []);
    if (invalid) {
      const retry = await saveEngineLevel(f.root, design, model(2, 3));
      assert.equal(retry.hash, digest(await readFile(f.target)), "A refused save does not poison the queue");
    }
  });
}

test("a held save does not block a different engine target", async t => {
  const a = await fixture(t), b = await fixture(t);
  const first = saveEngineLevel(a.root, design, model(1, 1));
  await waitForFile(join(a.root, "first-read"));
  try {
    const independent = await saveEngineLevel(b.root, design, model(2, 2));
    assert.equal(independent.hash, digest(await readFile(b.target)));
  } finally { await a.release(); }
  await first;
});

test("independent persistence instances cannot rename each other's checked bytes", async t => {
  const f = await fixture(t);
  const url = new URL("../src/game-studio/engineEditor.ts", import.meta.url);
  url.searchParams.set("saveIsolation", "independent-owner");
  const independent = await import(url.href) as {saveEngineLevel: typeof saveEngineLevel};
  const first = saveEngineLevel(f.root, design, model(1, 1));
  await waitForFile(join(f.root, "first-read"));
  try {
    const second = await independent.saveEngineLevel(f.root, design, model(2, 2));
    assert.equal(second.hash, digest(await readFile(f.target)));
  } finally { await f.release(); }
  const checked = await first;
  assert.equal(checked.hash, digest(await readFile(f.target)));
  assert.deepEqual(await readFile(f.target), encodeOfld(model(1, 1)));
  assert.deepEqual((await readdir(join(f.root, "assets"))).filter(name => name.includes(".check")), []);
});
