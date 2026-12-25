// Run with: pnpm exec tsx --test tests/workspace-find-replace.test.ts
// specs/find-in-files.md: the Host's find in files and replace on a temporary Git project through
// the real file service (its file index, the editor's save path and the undo journal).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createFileService } from "../packages/services/src/file/fileService.ts";
import { applyWorkspaceReplace, buildWorkspaceFindMatcher, type WorkspaceFindResult } from "../packages/shared/src/workspaceFindReplace.ts";

let root: string;
const service = createFileService();

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-find-"));
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, ".gitignore"), "dist/\n*.log\n");
  await writeFile(join(root, "src", "a.ts"), "const oldName = 1;\nexport { oldName };\n// OLDNAME in a comment\n");
  await writeFile(join(root, "src", "b.ts"), "import { oldName } from './a';\nconsole.log(oldName, oldNameSuffix);\n");
  await writeFile(join(root, "README.md"), "Use oldName carefully.\r\nSecond line.\r\n");
  await writeFile(join(root, "dist", "bundle.js"), "oldName;\n");
  await writeFile(join(root, "debug.log"), "oldName\n");
  // `.env` is already left out of the file index; `secrets.yml` is in it and skipped as a secret.
  await writeFile(join(root, ".env"), "OLD_NAME=oldName\n");
  await writeFile(join(root, "secrets.yml"), "token: oldName\n");
  await writeFile(join(root, "notes.txt"), Buffer.concat([Buffer.from("oldName"), Buffer.from([0, 1, 2])]));
  await writeFile(join(root, "big.txt"), `${"x".repeat(2 * 1024 * 1024)}oldName`);
});

after(async () => {
  service.disposeAll();
  await rm(root, { recursive: true, force: true });
});

async function find(query: string, options: Partial<{ isRegex: boolean; caseSensitive: boolean; wholeWord: boolean; include: string }> = {}) {
  const result = await service.findInWorkspaceFiles!({
    workspaceRoot: root,
    query,
    isRegex: false,
    caseSensitive: false,
    wholeWord: false,
    ...options,
  });
  return result as Extract<WorkspaceFindResult, { status: "ok" }>;
}

test("finds text across the project, skipping ignored, secret, binary and large files", async () => {
  const result = await find("oldName");
  assert.equal(result.status, "ok");
  assert.deepEqual(result.files.map((file) => file.relativePath), ["README.md", "src/a.ts", "src/b.ts"]);
  // Case-insensitive by default: the comment's OLDNAME counts too.
  assert.equal(result.files.find((file) => file.relativePath === "src/a.ts")!.matches.length, 3);
  assert.equal(result.skipped.secret, 1);
  assert.equal(result.skipped.binary, 1);
  assert.equal(result.skipped.tooLarge, 1);
  const readme = result.files.find((file) => file.relativePath === "README.md")!;
  assert.deepEqual(readme.matches[0], {
    line: 1,
    column: 4,
    length: 7,
    lineText: "Use oldName carefully.",
    previewColumn: 4,
    matchText: "oldName",
    captures: [],
  });
  assert.equal(readme.total, 1);
  assert.equal(result.matchTotal, result.matchCount);

  const exact = await find("oldName", { caseSensitive: true, wholeWord: true });
  assert.equal(exact.matchCount, 5, "whole word leaves out oldNameSuffix and OLDNAME");
  const onlyTs = await find("oldName", { include: "*.ts" });
  assert.deepEqual(onlyTs.files.map((file) => file.relativePath), ["src/a.ts", "src/b.ts"]);
  const regex = await find("old(\\w+) \\}", { isRegex: true, caseSensitive: true });
  assert.equal(regex.matchCount, 2, "`{ oldName }` in a.ts and b.ts");
  const invalid = await service.findInWorkspaceFiles!({ workspaceRoot: root, query: "(", isRegex: true, caseSensitive: false, wholeWord: false });
  assert.equal(invalid.status, "invalid");
});

test("the preview matcher and the replace agree, including groups and CRLF lines", () => {
  const matcher = buildWorkspaceFindMatcher({ query: "old(?<rest>\\w+)", isRegex: true, caseSensitive: true, wholeWord: false });
  assert.ok(matcher.ok);
  const replaced = applyWorkspaceReplace("a oldName b\r\noldX\r\n", matcher.regex, "new$<rest>[$1|$&|$$]");
  assert.equal(replaced.text, "a newName[Name|oldName|$] b\r\nnewX[X|oldX|$]\r\n");
  assert.equal(replaced.replacements, 2);
});

test("replace writes unchanged files, reports a changed one, and undo restores what it wrote", async () => {
  const search = await find("oldName", { caseSensitive: true, wholeWord: true });
  const files = search.files.map((file) => ({ path: file.path, expectedSha256: file.version.sha256 }));
  // README changes after the search: it must not be replaced.
  await writeFile(join(root, "README.md"), "Use oldName carefully.\r\nEdited meanwhile.\r\n");
  const replaced = await service.replaceInWorkspaceFiles!({
    workspaceRoot: root,
    query: "oldName",
    isRegex: false,
    caseSensitive: true,
    wholeWord: true,
    replacement: "newName",
    files,
  });
  assert.equal(replaced.status, "ok");
  if (replaced.status !== "ok") return;
  const byName = new Map(replaced.files.map((file) => [file.path.split("/").at(-1), file]));
  assert.equal(byName.get("README.md")!.status, "changed");
  assert.equal(byName.get("a.ts")!.replacements, 2);
  assert.equal(byName.get("b.ts")!.replacements, 2);
  assert.equal(await readFile(join(root, "src", "b.ts"), "utf8"), "import { newName } from './a';\nconsole.log(newName, oldNameSuffix);\n");
  assert.ok(replaced.replaceId);

  // b.ts is edited again after the replacement: undo leaves it and restores a.ts.
  await writeFile(join(root, "src", "b.ts"), "// my own edit\n");
  const undone = await service.undoWorkspaceReplace!({ workspaceRoot: root, replaceId: replaced.replaceId! });
  assert.equal(undone.status, "ok");
  if (undone.status !== "ok") return;
  assert.deepEqual(undone.restored.map((path) => path.split("/").at(-1)), ["a.ts"]);
  assert.deepEqual(undone.skipped.map((entry) => entry.path.split("/").at(-1)), ["b.ts"]);
  assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "const oldName = 1;\nexport { oldName };\n// OLDNAME in a comment\n");
  assert.equal(await readFile(join(root, "src", "b.ts"), "utf8"), "// my own edit\n");
  const again = await service.undoWorkspaceReplace!({ workspaceRoot: root, replaceId: replaced.replaceId! });
  assert.equal(again.status, "unknown");
});
