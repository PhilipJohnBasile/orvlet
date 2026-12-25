import assert from "node:assert/strict";
import { test } from "node:test";
import { massDeletionRefusal } from "../src/tool/edit-deletion-guard.ts";

const file = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";

test("a small edit passes", () => {
  assert.equal(massDeletionRefusal(file, file.replace("line 3\n", "line three\n")), undefined);
  assert.equal(massDeletionRefusal(file, file.replace("line 3\nline 4\n", "")), undefined);
});

test("deleting most of a file is refused with the counts", () => {
  const kept = file.split("\n").slice(0, 10).join("\n") + "\n";
  const message = massDeletionRefusal(file, kept);
  assert.match(message ?? "", /remove 30 of 40 lines \(75%\)/u);
  assert.match(message ?? "", /Write tool/u);
  assert.ok(massDeletionRefusal(file, "") !== undefined, "emptying a file is refused");
});

test("short files are not guarded", () => {
  assert.equal(massDeletionRefusal("a\nb\nc\n", ""), undefined);
});

test("the real Edit handler stops a mass deletion and leaves the file untouched; a small edit applies", async () => {
  const { mkdtemp, readFile, realpath, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { NodeFileSystemAdapter } = await import("../../adapters/src/fs/index.ts");
  const { editToolEntry } = await import("../src/tool/handlers/edit.ts");
  const { readToolEntry } = await import("../src/tool/handlers/read.ts");
  const { EditErrorCode } = await import("@orvlet/contracts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-massdel-")));
  try {
    const path = join(root, "big.txt");
    const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
    await writeFile(path, body);
    const context = {
      toolCallId: "call",
      traceId: "trace",
      abortSignal: new AbortController().signal,
      fileSystemPort: new NodeFileSystemAdapter(),
      readFileState: new Map(),
      workingDirectory: root,
      workspaceRoot: root,
      sessionId: "session",
    } as never;
    await readToolEntry.handler({ file_path: path }, context);
    const doomed = body.split("\n").slice(0, 30).join("\n") + "\n";
    const refused = (await editToolEntry.handler({ file_path: path, old_string: doomed, new_string: "" }, context)) as Record<string, unknown>;
    assert.equal(refused.result, false);
    assert.equal(refused.errorCode, EditErrorCode.MASS_DELETION);
    assert.equal(await readFile(path, "utf8"), body, "file unchanged");
    const ok = (await editToolEntry.handler({ file_path: path, old_string: "line 1\n", new_string: "one\n" }, context)) as Record<string, unknown>;
    assert.notEqual(ok.result, false, JSON.stringify(ok));
    assert.match(await readFile(path, "utf8"), /^line 0\none\n/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
