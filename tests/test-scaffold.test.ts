// Test scaffolds for new exported functions (specs/test-explorer.md, "Test scaffolds"): the scanner,
// edge cases from parameter types, create-then-extend without overwriting, and the generated file
// run by the real node:test runner through the Test Explorer.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { testExplorerSnapshotSchema, type DebugWorkspace } from "../packages/shared/src/debug-workbench.js";
import { edgeCases, exportedFunctions } from "../packages/services/src/debug-workbench/testing/testScaffold.js";
import { createTestExplorerService } from "../packages/services/src/debug-workbench/testing/testExplorerService.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";

const TRUSTED = { isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) };

const SOURCE = `// export function commented(a) {}
const text = "export function inString() {}";
export function total(prices: number[], tax = 0): number {
  return prices.reduce((sum, price) => sum + price, 0) * (1 + tax);
}
export async function load(name: string, retries?: number): Promise<string> {
  return name.repeat(retries ?? 1);
}
export const greet = (who: { first: string; last: string }, loud: boolean) => (loud ? who.first.toUpperCase() : who.first);
export const double = n => n * 2;
export default function main(...args: string[]) {
  return args.length;
}
function internal() {}
`;

test("the scanner finds exported functions and their parameters, not comments or strings", () => {
  const functions = exportedFunctions(SOURCE);
  assert.deepEqual(
    functions.map((fn) => [fn.name, fn.isDefault, fn.params.map((param) => `${param.name}${param.optional ? "?" : ""}:${param.type ?? ""}`)]),
    [
      ["total", false, ["prices:number[]", "tax?:"]],
      ["load", false, ["name:string", "retries?:number"]],
      ["main", true, ["...args:string[]"]],
      ["greet", false, ["who:{ first: string; last: string }", "loud:boolean"]],
      ["double", false, ["n:"]],
    ],
  );
  assert.deepEqual(edgeCases(functions[0]!), [
    "returns the expected result for a typical input",
    "handles an empty prices array",
    "handles a prices array with one element",
    "works when tax is omitted",
  ]);
  assert.ok(edgeCases(functions[1]!).includes("handles non-ASCII text in name"));
  assert.ok(edgeCases(functions[1]!).includes("handles retries = NaN"));
  assert.ok(edgeCases(functions[4]!).includes("handles unusual inputs (empty, zero, missing values)"));
});

test("scaffold creates a runnable node:test file, then adds only new functions, and stays inside the workspace", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-scaffold-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-scaffold-data-"));
  const outside = await mkdtemp(join(tmpdir(), "orvlet-scaffold-out-"));
  const tests = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(root, "math.js"), "export function add(a, b) {\n  return a + b;\n}\n");
    const first = await tests.scaffold({ workspace, path: "math.js" });
    assert.deepEqual(first, { testPath: join(root, "math.test.js"), created: true, added: ["add"] });
    const created = await readFile(join(root, "math.test.js"), "utf8");
    assert.match(created, /import \{ add \} from "\.\/math\.js";/u);

    // A new function: only it is added; the existing file is kept.
    await writeFile(join(root, "math.test.js"), `${created}\n// my own note\n`);
    await writeFile(join(root, "math.js"), "export function add(a, b) {\n  return a + b;\n}\nexport function negate(value: number) {\n  return -value;\n}\n");
    const second = await tests.scaffold({ workspace, path: "math.js" });
    assert.deepEqual(second.added, ["negate"]);
    const extended = await readFile(join(root, "math.test.js"), "utf8");
    assert.match(extended, /my own note/u);
    assert.match(extended, /import \{ negate \} from "\.\/math\.js";/u);
    assert.equal((await tests.scaffold({ workspace, path: "math.js" })).added.length, 0, "nothing new");

    // The generated file runs with the real runner: real checks pass, edge cases are to-dos.
    await writeFile(join(root, "math.js"), "export function add(a, b) {\n  return a + b;\n}\nexport function negate(value) {\n  return -value;\n}\n");
    await tests.discover({ workspace });
    const { runId } = await tests.run({ workspace, files: [join(root, "math.test.js")] });
    const deadline = Date.now() + 30_000;
    let snapshot = testExplorerSnapshotSchema.parse(await tests.getState({ workspace }));
    while ((snapshot.run?.id !== runId || snapshot.run.state === "running") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = testExplorerSnapshotSchema.parse(await tests.getState({ workspace }));
    }
    assert.equal(snapshot.run?.state, "passed", snapshot.run?.output);
    const items = snapshot.files.flatMap((file) => file.items);
    assert.equal(items.filter((item) => item.label === "is an exported function" && item.status === "passed").length, 2);
    assert.ok(items.some((item) => item.status === "todo"), "edge cases are reported as to-do");

    await writeFile(join(outside, "x.js"), "export function x() {}\n");
    await symlink(join(outside, "x.js"), join(root, "link.js"));
    await assert.rejects(tests.scaffold({ workspace, path: "link.js" }), /inside this workspace/u);
    await assert.rejects(tests.scaffold({ workspace, path: join(outside, "x.js") }), /inside this workspace/u);
    await assert.rejects(tests.scaffold({ workspace, path: "math.test.js" }), /already a test file/u);
  } finally {
    await tests.disposeAllAndWait();
    for (const path of [root, data, outside]) await rm(path, { recursive: true, force: true });
  }
});

test("scaffolds never follow a symbolic link, never replace an unreadable test file, and ignore planted temporary names", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-scaffold-safe-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-scaffold-safe-data-"));
  const outside = await mkdtemp(join(tmpdir(), "orvlet-scaffold-safe-out-"));
  const tests = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    // A symbolic link as the test file: refused, the outside file neither read in nor changed.
    await writeFile(join(outside, "secret.txt"), "SECRET-OUTSIDE\n");
    await writeFile(join(root, "a.ts"), "export function add(a: number, b: number) { return a + b; }\n");
    await symlink(join(outside, "secret.txt"), join(root, "a.test.ts"));
    await assert.rejects(tests.scaffold({ workspace, path: "a.ts" }), /symbolic link/u);
    assert.equal((await lstat(join(root, "a.test.ts"))).isSymbolicLink(), true);
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "SECRET-OUTSIDE\n");

    // A link planted at the old temporary name is never written through.
    await writeFile(join(root, "b.ts"), "export const mul = (x: number) => x * 2;\n");
    await symlink(join(outside, "pwned.txt"), join(root, `b.test.ts.${process.pid}.tmp`));
    const result = await tests.scaffold({ workspace, path: "b.ts" });
    assert.deepEqual(result.added, ["mul"]);
    assert.equal(existsSync(join(outside, "pwned.txt")), false);
    assert.equal((await lstat(join(root, "b.test.ts"))).isFile(), true);

    // An existing test file that cannot be read is an error, never treated as missing.
    await writeFile(join(root, "c.ts"), "export function f(s: string) {}\n");
    await writeFile(join(root, "c.test.ts"), "// precious user tests\n");
    await chmod(join(root, "c.test.ts"), 0o000);
    await assert.rejects(tests.scaffold({ workspace, path: "c.ts" }), /cannot be read/u);
    await chmod(join(root, "c.test.ts"), 0o644);
    assert.equal(await readFile(join(root, "c.test.ts"), "utf8"), "// precious user tests\n");
  } finally {
    await tests.disposeAllAndWait();
    for (const path of [root, data, outside]) await rm(path, { recursive: true, force: true });
  }
});
