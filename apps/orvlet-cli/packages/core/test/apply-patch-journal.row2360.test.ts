// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/apply-patch-journal.row2360.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";

const patch = ["*** Begin Patch", "*** Update File: a.txt", "@@", " one", "-two", "+TWO", " three", "*** Add File: c.txt", "+new", "*** End Patch"].join("\n");

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-patch-journal-")));
  await writeFile(join(root, "a.txt"), "one\ntwo\nthree\n");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const context = (root: string) =>
  ({
    toolCallId: "call",
    traceId: "trace",
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session",
  }) as never;

const apply = async (root: string) => (await applyPatchToolEntry.handler({ patch_text: patch }, context(root))) as Record<string, unknown>;

test("the same patch sent twice is applied once", async () => {
  const p = await project();
  try {
    const first = await apply(p.root);
    assert.notEqual(first.result, false, JSON.stringify(first));
    assert.equal(await readFile(join(p.root, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    const second = await apply(p.root);
    assert.notEqual(second.result, false, JSON.stringify(second));
    assert.match(String(second.summary), /Already applied/u);
    assert.equal(await readFile(join(p.root, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    assert.equal(await readFile(join(p.root, "c.txt"), "utf8"), "new\n");
  } finally {
    await p.cleanup();
  }
});

test("a run killed between its writes is undone, and resending the patch applies it exactly once", async () => {
  const p = await project();
  try {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "fixtures-apply-patch-kill.row2360.ts"), p.root, patch],
      { encoding: "utf8", timeout: 60_000, cwd: join(import.meta.dirname, "..", "..", "..", "..", "..") },
    );
    assert.equal(child.signal, "SIGKILL", `the child must be killed mid-write: ${child.stderr}`);
    // The kill left the tree half-changed: a.txt written, c.txt not yet.
    assert.equal(await readFile(join(p.root, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    await assert.rejects(readFile(join(p.root, "c.txt"), "utf8"));

    const resumed = await apply(p.root);
    assert.notEqual(resumed.result, false, JSON.stringify(resumed));
    assert.doesNotMatch(String(resumed.summary), /Already applied/u);
    assert.equal(await readFile(join(p.root, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    assert.equal(await readFile(join(p.root, "c.txt"), "utf8"), "new\n");
    assert.match(String((await apply(p.root)).summary), /Already applied/u);
  } finally {
    await p.cleanup();
  }
});

test("credential and secret files are refused by default, for add, update, move and delete, and nothing is journaled", async () => {
  const p = await project();
  try {
    await writeFile(join(p.root, ".env"), "TOKEN=abc\n");
    await writeFile(join(p.root, "id_rsa"), "-----BEGIN PRIVATE KEY-----\n");
    const cases = [
      ["*** Begin Patch", "*** Update File: .env", "@@", "-TOKEN=abc", "+TOKEN=def", "*** End Patch"],
      ["*** Begin Patch", "*** Delete File: id_rsa", "*** End Patch"],
      ["*** Begin Patch", "*** Add File: sub/.env.local", "+X=1", "*** End Patch"],
      ["*** Begin Patch", "*** Update File: a.txt", "*** Move to: .npmrc", "@@", " one", "-two", "+TWO", "*** End Patch"],
    ];
    for (const lines of cases) {
      const result = (await applyPatchToolEntry.handler({ patch_text: lines.join("\n") }, context(p.root))) as Record<string, unknown>;
      assert.equal(result.result, false, lines.join("|"));
      assert.equal(result.errorCode, 11, String(result.message));
      assert.match(String(result.message), /credentials or secrets/u);
    }
    assert.equal(await readFile(join(p.root, ".env"), "utf8"), "TOKEN=abc\n");
    assert.equal(await readFile(join(p.root, "id_rsa"), "utf8"), "-----BEGIN PRIVATE KEY-----\n");
    assert.equal(await readFile(join(p.root, "a.txt"), "utf8"), "one\ntwo\nthree\n");
    await assert.rejects(readFile(join(p.root, ".orvlet", "patch-journal"), "utf8"), "no journal directory content was written");
    const { readdir } = await import("node:fs/promises");
    await assert.rejects(readdir(join(p.root, ".orvlet", "patch-journal")), "no journal was created for refused patches");
  } finally {
    await p.cleanup();
  }
});
