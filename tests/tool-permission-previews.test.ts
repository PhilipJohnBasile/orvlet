import test from "node:test";
import assert from "node:assert/strict";
import { readPermissionEditTarget, applyLiteralEdit } from "../packages/ui/src/lib/permissionEditDiff.js";

function parseCommandPreview(input: unknown): { command: string; args: string[] } | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const rawCommand = typeof record.command === "string" ? record.command.trim() : "";
  if (!rawCommand) return null;
  const parts = rawCommand.split(/\s+/);
  return {
    command: parts[0] || "",
    args: parts.slice(1),
  };
}

test("tool permission preview extracts exact shell command and arguments", () => {
  const input = { command: "npm test -- --coverage" };
  const preview = parseCommandPreview(input);
  assert.ok(preview);
  assert.equal(preview.command, "npm");
  assert.deepEqual(preview.args, ["test", "--", "--coverage"]);
});

test("tool permission preview inspects affected files and paths for file write/edit", () => {
  const input = {
    file_path: "src/server.ts",
    old_string: "const PORT = 3000;",
    new_string: "const PORT = 8080;",
  };
  const target = readPermissionEditTarget(input);
  assert.ok(target);
  assert.equal(target.filePath, "src/server.ts");
  const transformed = target.apply("const PORT = 3000;\napp.listen(PORT);");
  assert.equal(transformed, "const PORT = 8080;\napp.listen(PORT);");
});

test("tool permission preview handles literal edit replacements safely", () => {
  const original = "function hello() { return 'world'; }";
  const replaced = applyLiteralEdit(original, "'world'", "'universe'", false);
  assert.equal(replaced, "function hello() { return 'universe'; }");

  // Non-matching target returns null
  const failed = applyLiteralEdit(original, "nonexistent", "replacement", false);
  assert.equal(failed, null);
});
