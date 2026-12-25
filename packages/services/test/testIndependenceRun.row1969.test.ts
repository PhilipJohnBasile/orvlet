// Row 1969 wiring: test command inference and the user-requested pass (specs/test-independence-mutation.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inferTestCommand, runTestIndependence } from "../src/session/testIndependenceRun.js";

const MATH = `export function isAdult(age) {\n  return age >= 18;\n}\n`;
const WEAK = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { isAdult } from "../src/math.js";\ntest("weak", () => {\n  assert.equal(typeof isAdult(40), "boolean");\n});\n`;

async function project(pkg: object | null): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "orvlet-infer-"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "test"));
  if (pkg) await writeFile(path.join(root, "package.json"), JSON.stringify(pkg));
  await writeFile(path.join(root, "src/math.js"), MATH);
  await writeFile(path.join(root, "test/math.test.js"), WEAK);
  return root;
}

test("the command is inferred per project from its own manifest", async () => {
  assert.deepEqual(await inferTestCommand(await project({ type: "module" }), ["test/math.test.js"]), ["node", "--test", "test/math.test.js"]);
  assert.deepEqual(await inferTestCommand(await project({ devDependencies: { vitest: "1" } }), ["a.test.ts"]), ["npx", "--no-install", "vitest", "run", "a.test.ts"]);
  assert.deepEqual(await inferTestCommand(await project({ devDependencies: { tsx: "1" } }), ["a.test.ts"]), ["node", "--import", "tsx", "--test", "a.test.ts"]);
  assert.equal(await inferTestCommand(await project(null), ["a.test.rb"]), null);
});

test("the pass survives a weak test, rejects paths outside the project and reports no command", async () => {
  const root = await project({ type: "module" });
  const outcome = await runTestIndependence({ root, tests: [path.join(root, "test/math.test.js")], sources: [path.join(root, "src/math.js")] });
  assert.equal(outcome.status, "completed");
  if (outcome.status === "completed") assert.ok(outcome.survived.length >= 1);
  assert.equal((await runTestIndependence({ root, tests: ["../x.test.js"], sources: ["src/math.js"] })).status, "rejected-path");
  assert.equal((await runTestIndependence({ root: await project(null), tests: ["test/math.test.js"], sources: ["src/math.js"] })).status, "no-test-command");
});
