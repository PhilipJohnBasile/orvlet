import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readStoredArtifactBytes } from "../src/storage/stored-artifact-read.js";

test("row 3152: artifact owner bounds reads and refuses leaf and directory symlink escapes", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "orvlet-share-artifact-"));
  const root = join(fixture, "store");
  const session = join(root, "session");
  try {
    await mkdir(session, { recursive: true });
    await writeFile(join(session, "attachment.txt"), "hello");
    await writeFile(join(fixture, "private.txt"), "private data");
    assert.equal((await readStoredArtifactBytes(root, session, "attachment.txt", 5)).toString(), "hello");
    await assert.rejects(readStoredArtifactBytes(root, session, "attachment.txt", 4), /read limit/u);
    await assert.rejects(readStoredArtifactBytes(root, session, "../private.txt", 32), /outside/u);
    await symlink(join(fixture, "private.txt"), join(session, "linked.txt"));
    await assert.rejects(readStoredArtifactBytes(root, session, "linked.txt", 32));
    await symlink(fixture, join(root, "linked-session"));
    await assert.rejects(readStoredArtifactBytes(root, join(root, "linked-session"), "private.txt", 32), /directory/u);
    await assert.rejects(readStoredArtifactBytes(root, session, "attachment.txt", Number.NaN), /limit/u);
    await writeFile(join(session, "empty.txt"), "");
    assert.equal((await readStoredArtifactBytes(root, session, "empty.txt", 0)).length, 0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
