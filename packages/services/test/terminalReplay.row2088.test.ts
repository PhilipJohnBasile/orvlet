// Terminal replay store and service (specs/terminal-replay-modes.md, row 2088).
// Run with: cd packages/services && pnpm exec tsx --test test/terminalReplay.row2088.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTerminalReplayStore, redactReplayText, TERMINAL_REPLAY_MAX_CHARS } from "../src/terminal/terminalReplayStore.js";

test("replay store saves redacted bounded text with mode 0600 and loads it back by workspace key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createTerminalReplayStore(join(dir, "replay"));
  await store.save("/w/one", ["$ echo hi\r\nhi\r\n", `${"x".repeat(TERMINAL_REPLAY_MAX_CHARS + 100)}`, "   "]);
  const loaded = await store.load("/w/one");
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0], "$ echo hi\r\nhi\r\n");
  assert.equal(loaded[1]!.length, TERMINAL_REPLAY_MAX_CHARS);
  assert.deepEqual(await store.load("/w/two"), []);
  const files = await readdir(join(dir, "replay"));
  assert.equal(files.length, 1);
  assert.equal((await stat(join(dir, "replay", files[0]!))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(dir, "replay", files[0]!), "utf8")).workspaceKey, "/w/one");
  await store.clear("/w/one");
  assert.deepEqual(await store.load("/w/one"), []);
});

test("secrets are removed before anything is written", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = `sk-ant-api03-${"A".repeat(60)}`;
  assert.ok(!redactReplayText(`export KEY=${key}\n`).includes(key));
  const store = createTerminalReplayStore(dir);
  await store.save("/w", [`export KEY=${key}\n`]);
  const raw = await readFile(join(dir, (await readdir(dir))[0]!), "utf8");
  assert.ok(!raw.includes(key));
});

test("an empty save never overwrites an earlier record", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createTerminalReplayStore(dir);
  await store.save("/w", ["kept\n"]);
  await store.save("/w", []);
  assert.deepEqual(await store.load("/w"), ["kept\r\n"]);
});
