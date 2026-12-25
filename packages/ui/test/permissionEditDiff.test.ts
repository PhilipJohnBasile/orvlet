// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionEditDiff.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyLiteralEdit,
  readPermissionEditTarget,
  resolvePermissionEditPath,
} from "../src/lib/permissionEditDiff.js";

const FILE = "def add(a,b):\n    return a-b\n\nprint(add(1,2))\n";

test("an Edit input yields the whole new file, so line numbers match the file", () => {
  const target = readPermissionEditTarget({
    file_path: "/ws/calc.py",
    old_string: "return a-b",
    new_string: "return a+b",
  });
  assert.ok(target);
  assert.equal(target.filePath, "/ws/calc.py");
  assert.equal(target.apply(FILE), FILE.replace("a-b", "a+b"));
  // The edit no longer applies (file changed): the caller falls back to the fragment preview.
  assert.equal(target.apply("unrelated"), null);
  assert.equal(target.apply(null), null);
});

test("replacement is literal and honors replace_all", () => {
  assert.equal(applyLiteralEdit("x $& x", "x", "$&", false), "$& $& x");
  assert.equal(applyLiteralEdit("a a a", "a", "b", true), "b b b");
  assert.equal(applyLiteralEdit("abc", "", "z", false), null);
});

test("MultiEdit applies edits in order and Write diffs against the current or empty file", () => {
  const multi = readPermissionEditTarget({
    file_path: "calc.py",
    edits: [
      { old_string: "a-b", new_string: "a+b" },
      { old_string: "print", new_string: "log" },
    ],
  });
  assert.equal(multi?.apply(FILE), "def add(a,b):\n    return a+b\n\nlog(add(1,2))\n");
  const write = readPermissionEditTarget({ file_path: "new.txt", content: "hello\n" });
  assert.equal(write?.apply(null), "hello\n");
  assert.equal(readPermissionEditTarget({ command: "ls" }), null);
});

test("relative paths resolve against the workspace", () => {
  assert.equal(resolvePermissionEditPath("./src/a.ts", "/ws/"), "/ws/src/a.ts");
  assert.equal(resolvePermissionEditPath("/abs/a.ts", "/ws"), "/abs/a.ts");
});
