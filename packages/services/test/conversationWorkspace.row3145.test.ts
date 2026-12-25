import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  chooseConversationWorkspacePath,
  promoteConversationWorkspace,
  PROMOTED_PROJECT_MARKER,
} from "../src/file/conversationWorkspace.ts";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row3145-"));
  const def = join(root, "workspace", "default");
  await mkdir(def, { recursive: true });
  await writeFile(join(def, "notes.md"), "agent output");
  return { root, def };
}

test("promotion marks the folder in place, moves nothing, and rotates the next folder", async () => {
  const { root, def } = await setup();
  try {
    assert.equal(await chooseConversationWorkspacePath(def), def);
    const first = await promoteConversationWorkspace(def, def);
    assert.equal(first.alreadyPromoted, false);
    assert.equal(await readFile(join(def, "notes.md"), "utf8"), "agent output");
    assert.ok(await stat(join(def, PROMOTED_PROJECT_MARKER)));
    assert.equal((await promoteConversationWorkspace(def, def)).alreadyPromoted, true);
    const day = new Date("2026-11-05T10:00:00Z");
    const next = await chooseConversationWorkspacePath(def, day);
    assert.equal(next, join(root, "workspace", "2026-11-05"));
    await mkdir(next, { recursive: true });
    await promoteConversationWorkspace(def, next);
    assert.equal(await chooseConversationWorkspacePath(def, day), join(root, "workspace", "2026-11-05-2"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("promotion refuses folders outside the No project root", async () => {
  const { root, def } = await setup();
  try {
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await assert.rejects(promoteConversationWorkspace(def, join(root, "elsewhere")));
    await assert.rejects(promoteConversationWorkspace(def, join(def, "..", "..")));
    await assert.rejects(promoteConversationWorkspace(def, join(root, "workspace", "missing")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
