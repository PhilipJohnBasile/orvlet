import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TurnFileWatcher, type TurnFileChange } from "../src/runtime/helpers/turn-file-watcher.js";
import type { ReadFileStateMap } from "../src/tool/types.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-turn-watch-"));
  const path = join(root, "example.txt");
  const state: ReadFileStateMap = new Map();
  const watchers: TurnFileWatcher[] = [];
  t.after(async () => {
    for (const watcher of watchers) watcher.stop();
    await rm(root, { recursive: true, force: true });
  });
  async function record(content: string) {
    await writeFile(path, content);
    const { size, mtimeMs } = await stat(path);
    state.set(path, { path, readAt: new Date(), content, sizeBytes: size, mtimeMs, isPartialView: false });
  }
  function start() {
    const changes: TurnFileChange[] = [];
    const watcher = new TurnFileWatcher({
      readFileState: state,
      workspaceRoot: root,
      notify: (batch) => changes.push(...batch),
      settleMs: 20,
      rescanMs: 75,
    });
    watchers.push(watcher);
    watcher.start();
    return { changes, watcher };
  }
  return { path, state, record, start };
}

async function expectChange(changes: TurnFileChange[], expected: TurnFileChange) {
  for (let i = 0; i < 100 && !changes.length; i++) await delay(50);
  assert.deepEqual(changes, [expected]);
}

test("reopening after Undo ignores the old difference but watches later edits", async (t) => {
  const { path, state, record, start } = await fixture(t);
  await record("edited");
  state.set(path, { ...state.get(path)!, restoredFromSession: true });
  await writeFile(path, "original");
  const { watcher, changes } = start();
  assert.deepEqual(watcher.watchedPaths(), [path]);
  await delay(650);
  assert.deepEqual(changes, []);
  await writeFile(path, "a new user edit");
  await expectChange(changes, { path, kind: "modified" });
  assert.equal(state.get(path)?.content, "edited", "the write-time guard still sees the stale read");
});

test("a late notification cannot trigger itself on the next turn", async (t) => {
  const { path, record, start } = await fixture(t);
  await record("first");
  const first = start();
  await writeFile(path, "second");
  await expectChange(first.changes, { path, kind: "modified" });
  first.watcher.stop();
  const followUp = start();
  await delay(650);
  assert.deepEqual(followUp.changes, []);
  await rm(path);
  await expectChange(followUp.changes, { path, kind: "deleted" });
  followUp.watcher.stop();
  const afterDeletion = start();
  await delay(650);
  assert.deepEqual(afterDeletion.changes, []);
});

test("a read and an external change before the first rescan still deliver one notice", async (t) => {
  const { path, record, start } = await fixture(t);
  const { watcher, changes } = start();
  assert.deepEqual(watcher.watchedPaths(), []);
  await record("first");
  await writeFile(path, "replaced before attachment");
  await expectChange(changes, { path, kind: "modified" });
  await delay(400);
  assert.equal(changes.length, 1);
});
