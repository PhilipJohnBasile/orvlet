// Run with: pnpm exec tsx --test tests/task-record-trash.row2055.test.ts
// Recoverable chat deletes (specs/recoverable-deletes.md): Main saves the task bundle to a private file and moves
// it to the Trash; a failed move leaves nothing behind and reports the failure so the chat is not deleted.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { taskRecordFileName } from "../packages/shared/src/task-record-trash.js";
import { trashTaskRecord } from "../packages/desktop/src/main/taskRecordTrash.js";

async function withTemp<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-trash-test-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the record is written to a private file, handed to the Trash and the staging folder is removed", async () => {
  await withTemp(async (root) => {
    const trashed: Array<{ path: string; text: string }> = [];
    const result = await trashTaskRecord(
      { fileName: taskRecordFileName("Fix the parser"), text: '{"format":"orvlet-task"}' },
      { tempRoot: () => root, trashItem: async (path) => void trashed.push({ path, text: await readFile(path, "utf8") }) },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(trashed.length, 1);
    assert.match(trashed[0]!.path, /orvlet-trash-[^/]+\/Fix the parser \(Orvlet chat\)\.orvlet-task\.json$/u);
    assert.equal(trashed[0]!.text, '{"format":"orvlet-task"}');
    assert.deepEqual(await readdir(root), [], "nothing is left in the staging folder");
  });
});

test("a Trash that refuses the file leaves nothing behind and reports why", async () => {
  await withTemp(async (root) => {
    const result = await trashTaskRecord(
      { fileName: taskRecordFileName("x"), text: "{}" },
      {
        tempRoot: () => root,
        trashItem: async () => {
          throw new Error("The Trash is not available.");
        },
      },
    );
    assert.deepEqual(result, { ok: false, message: "The Trash is not available." });
    assert.deepEqual(await readdir(root), []);
  });
});

test("invalid requests are refused before anything is written", async () => {
  await withTemp(async (root) => {
    const deps = { tempRoot: () => root, trashItem: async () => assert.fail("must not reach the Trash") };
    for (const request of [
      { fileName: "plain.txt", text: "{}" },
      { fileName: ".hidden.orvlet-task.json", text: "{}" },
      { text: "{}" },
      { fileName: "x.orvlet-task.json", text: "" },
      null,
    ]) {
      assert.equal((await trashTaskRecord(request, deps)).ok, false);
    }
    // A name that climbs out of the folder is refused; one with a separator inside is flattened into a single file name.
    assert.equal((await trashTaskRecord({ fileName: "../escape.orvlet-task.json", text: "{}" }, deps)).ok, false);
    const seen: string[] = [];
    await trashTaskRecord({ fileName: "a/b.orvlet-task.json", text: "{}" }, { tempRoot: () => root, trashItem: async (path) => void seen.push(path) });
    assert.match(seen[0] ?? "", /orvlet-trash-[^/]+\/a_b\.orvlet-task\.json$/u);
    assert.deepEqual(await readdir(root), []);
  });
});

test("file names are made safe and always end with the bundle suffix", () => {
  assert.equal(taskRecordFileName("a/b\\c:d"), "a b c d (Orvlet chat).orvlet-task.json");
  assert.equal(taskRecordFileName("   "), "Untitled (Orvlet chat).orvlet-task.json");
  assert.equal(taskRecordFileName("..secret"), "secret (Orvlet chat).orvlet-task.json");
  assert.ok(taskRecordFileName("x".repeat(500)).length <= 140);
});
