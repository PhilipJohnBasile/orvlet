// The import-cycle ratchet (specs/code-quality-gates.md, "Import cycles").
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  importCycleViolations,
  measureImportCycles,
  updateImportCycleBaseline,
} from "../scripts/architecture/import-cycle-ratchet.mjs";

const violation = (fields) => fields;

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), "orvlet-cycles-"));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return root;
}

test("value, type and import() edges form cycles; test files and other packages do not", async () => {
  const root = await fixture({
    "packages/a/src/one.ts": 'import { two } from "./two.js";\nexport const one = two;\n',
    "packages/a/src/two.ts": 'import type { Three } from "./three.js";\nexport const two = 2; export type T = Three;\n',
    "packages/a/src/three.ts": 'export type Three = import("./one.js").One;\nexport type One = 1;\n',
    "packages/a/src/leaf.ts": 'import { one } from "./one.js";\nexport const leaf = one;\n',
    "packages/a/src/leaf.test.ts": 'import { leaf } from "./leaf.js";\nimport "./leaf.test.ts";\n',
    "packages/b/src/index.ts": 'export * from "@orvlet/a";\n',
  });
  try {
    const measured = await measureImportCycles(root);
    assert.deepEqual(
      { sccs: measured["packages/a/src"].sccs, files: measured["packages/a/src"].files },
      { sccs: 1, files: 3 },
    );
    assert.deepEqual(measured["packages/b/src"], { sccs: 0, files: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the check fails when a root gains files in cycles and passes once the baseline is updated or the cycle is broken", async () => {
  const root = await fixture({
    "packages/a/src/one.ts": 'import "./two.js";\n',
    "packages/a/src/two.ts": "export const two = 2;\n",
  });
  try {
    await updateImportCycleBaseline(root);
    assert.deepEqual(await importCycleViolations({ cwd: root, violation }), []);
    await writeFile(path.join(root, "packages/a/src/two.ts"), 'import "./one.js";\nexport const two = 2;\n');
    const [found, ...rest] = await importCycleViolations({ cwd: root, violation });
    assert.equal(rest.length, 0);
    assert.equal(found.rule, "import-cycles");
    assert.equal(found.detail, "1/2");
    assert.match(found.message, /packages\/a\/src has 1 import cycle groups over 2 files; the baseline allows 0 over 0/u);
    await updateImportCycleBaseline(root);
    assert.deepEqual(await importCycleViolations({ cwd: root, violation }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("splitting a group into smaller ones over fewer files is not a regression", async () => {
  const root = await fixture({
    "packages/a/src/a.ts": 'import "./b.js";\nimport "./c.js";\n',
    "packages/a/src/b.ts": 'import "./a.js";\n',
    "packages/a/src/c.ts": 'import "./d.js";\n',
    "packages/a/src/d.ts": 'import "./a.js";\n',
  });
  try {
    await updateImportCycleBaseline(root);
    // a<->b stays, c<->d becomes its own cycle, a no longer reaches c: 2 groups over 4 files is not fewer files.
    await writeFile(path.join(root, "packages/a/src/a.ts"), 'import "./b.js";\n');
    await writeFile(path.join(root, "packages/a/src/d.ts"), 'import "./c.js";\n');
    assert.equal((await importCycleViolations({ cwd: root, violation })).length, 1);
    // Breaking c<->d too leaves 1 group over 2 files: progress.
    await writeFile(path.join(root, "packages/a/src/d.ts"), "export {};\n");
    assert.deepEqual(await importCycleViolations({ cwd: root, violation }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
