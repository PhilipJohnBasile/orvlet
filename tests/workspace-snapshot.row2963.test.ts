// specs/workspace-snapshots.md: snapshots, file and symbol comparison, and fail-closed completeness.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSnapshot, compareSnapshots, extractSymbols, isTestFile, languageOf } from "../packages/shared/src/workspace-snapshot.ts";
import { takeSnapshot } from "../packages/services/src/brain/workspaceWalk.ts";

test("symbols are read from TypeScript, JavaScript, Python and Swift lines; other languages are unknown, not empty", () => {
  const ts = extractSymbols("a.ts", ["export function load(a: string): number {", "export class Store {", "export const parse = async (x: string) => x;", "export interface Opts {", "const hidden = 1;"].join("\n"));
  assert.deepEqual(ts?.map((symbol) => `${symbol.kind}:${symbol.name}`), ["function:load", "class:Store", "function:parse", "type:Opts"]);
  assert.deepEqual(extractSymbols("m.py", "def run(x):\n  pass\nclass Job:\n  async def go(self):\n    pass")?.map((symbol) => symbol.name), ["run", "Job", "go"]);
  const swift = extractSymbols("a.swift", "public struct Cache {\n  func lookup(key: String) -> Int { return 0 }\n}\n");
  assert.deepEqual(swift?.map((symbol) => `${symbol.kind}:${symbol.name}`), ["type:Cache", "function:lookup"]);
  assert.equal(extractSymbols("a.rb", "def x; end"), null);
  assert.deepEqual(extractSymbols("empty.ts", ""), []);
  assert.equal(languageOf("x.tsx"), "typescript");
  assert.equal(isTestFile("src/a.test.ts") && isTestFile("tests/b.py") && isTestFile("pkg/test_c.py"), true);
  assert.equal(isTestFile("src/contest.ts"), false);
});

test("a walked workspace lists files with hashes, skips build folders, hidden files and symlinks, and compares to the next snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-snap-"));
  try {
    await mkdir(join(dir, "src"));
    await mkdir(join(dir, "node_modules"));
    await writeFile(join(dir, "src/a.ts"), "export function one(a: number) { return a; }\n");
    await writeFile(join(dir, "src/b.ts"), "export function two() { return 2; }\n");
    await writeFile(join(dir, "src/a.test.ts"), "// test\n");
    await writeFile(join(dir, "node_modules/x.js"), "skip me");
    await writeFile(join(dir, ".secret"), "hidden");
    await symlink(join(dir, "src/a.ts"), join(dir, "link.ts"));
    const first = await takeSnapshot(dir);
    assert.deepEqual(first.files.map((file) => file.path), ["src/a.test.ts", "src/a.ts", "src/b.ts"]);
    assert.equal(first.testFiles, 1);
    assert.deepEqual(first.incomplete, []);
    const same = compareSnapshots(first, await takeSnapshot(dir));
    assert.equal(same.noChange, true);
    await writeFile(join(dir, "src/a.ts"), "export function one(a: number, b: number) { return a + b; }\nexport function three() {}\n");
    await writeFile(join(dir, "src/b.ts"), "export function two() { return 22; }\n");
    await writeFile(join(dir, "src/c.ts"), "export const c = 1;\n");
    const diff = compareSnapshots(first, await takeSnapshot(dir));
    assert.deepEqual([diff.added, diff.removed, diff.changed], [["src/c.ts"], [], ["src/a.ts", "src/b.ts"]]);
    assert.deepEqual(diff.symbols, [{ path: "src/a.ts", added: ["function:three"], removed: [], signatureChanged: ["function:one"] }]);
    assert.deepEqual(diff.bodyOnly, ["src/b.ts"]);
    assert.equal(diff.complete, true);
    assert.equal(diff.noChange, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fail closed: a cut snapshot, a skipped large file or unread symbols make the comparison incomplete and never 'no change'", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-snap-"));
  try {
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
    await writeFile(join(dir, "b.ts"), "export const b = 1;\n");
    await writeFile(join(dir, "big.ts"), "x".repeat(200));
    const cut = await takeSnapshot(dir, { maxFiles: 1 });
    assert.equal(cut.files.length, 1);
    assert.match(cut.incomplete[0]!.reason, /file limit of 1 reached/u);
    const large = await takeSnapshot(dir, { maxFileBytes: 100 });
    assert.match(large.incomplete[0]!.reason, /larger than 100 bytes/u);
    const full = await takeSnapshot(dir);
    const vsCut = compareSnapshots(cut, full);
    assert.equal(vsCut.complete, false);
    assert.equal(compareSnapshots(cut, cut).noChange, false, "identical but incomplete is still not 'no change'");
    assert.match(vsCut.summary, /INCOMPLETE/u);
    const swift = buildSnapshot([{ path: "x.swift", sha256: "1", bytes: 1, language: "swift", test: false, symbols: null }], []);
    const swiftAfter = buildSnapshot([{ path: "x.swift", sha256: "2", bytes: 1, language: "swift", test: false, symbols: null }], []);
    const unknown = compareSnapshots(swift, swiftAfter);
    assert.deepEqual(unknown.symbolsUnknown, ["x.swift"]);
    assert.equal(unknown.complete, false);
    assert.equal(compareSnapshots(full, full).noChange, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
