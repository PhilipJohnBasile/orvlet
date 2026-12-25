// Row 1511 (specs/task-history-deletion.md, "App window storage"): Main's localStorage residue
// purge with fake windows and a real temporary database folder. The real Chromium behaviour (the
// database recreated on a full clear) is checked in the Electron fixture
// tests/fixtures/memory-source-deletion-electron-row1511.mjs.
// Run: pnpm exec tsx --test tests/local-storage-residue-purge-row1511.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalStorageResiduePurge, localStorageOriginOf, localStorageOriginsIn } from "../packages/desktop/src/main/localStorageResiduePurge.ts";

const logger = { info: () => {}, warn: () => {} };

async function storageFolder(t: test.TestContext, origins: string[]) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-ls-purge-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const directory = join(base, "Local Storage", "leveldb");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "000003.log"), Buffer.concat(origins.map((origin) => Buffer.from(`\x01\x0cMETA:${origin}\x0a\x08\x01VERSION\x01_${origin}\x00\x01draft`, "latin1"))));
  await writeFile(join(directory, "MANIFEST-000001"), "META:https://ignored.example");
  return base;
}

/** A fake window whose localStorage is a Map shared by the session, like one origin's storage. */
function fakeWindows(storagePath: string, url = "file:///app/index.html") {
  const storage = new Map<string, string>([["keep", "ok"], ["orvlet-chat-prompt-history:/p", "[]"]]);
  const log: string[] = [];
  const session = {
    storagePath,
    clearStorageData: async (options: { storages: string[]; origin?: string }) => {
      assert.deepEqual(options, { storages: ["localstorage"] }, "the whole session's localStorage, not one origin");
      log.push("clear");
      storage.clear();
    },
    flushStorageData: () => log.push("flush"),
  };
  const window = (name: string, failing = false) => ({
    destroyed: false,
    session,
    getURL: () => url,
    isDestroyed() {
      return this.destroyed;
    },
    executeJavaScript: async (code: string) => {
      if (failing) throw new Error("gone");
      // The two scripts Main runs: read everything, or write a copy back.
      if (code.startsWith("JSON.stringify")) {
        log.push(`read:${name}`);
        return JSON.stringify([...storage.entries()]);
      }
      log.push(`write:${name}`);
      const entries = JSON.parse(code.slice(code.indexOf("of ") + 3, code.indexOf(") if"))) as Array<[string, string]>;
      for (const [key, value] of entries) storage.set(key, value);
      return true;
    },
  });
  return { storage, log, window };
}

test("origin of file pages and META records", async (t) => {
  assert.equal(localStorageOriginOf("file:///Applications/Orvlet.app/index.html"), "file://");
  assert.equal(localStorageOriginOf("http://localhost:5173/?x=1"), "http://localhost:5173");
  assert.equal(localStorageOriginOf("data:text/html,x"), null);
  const base = await storageFolder(t, ["file://", "http://localhost:5173"]);
  assert.deepEqual([...(await localStorageOriginsIn(join(base, "Local Storage", "leveldb")))].sort(), ["file://", "http://localhost:5173"]);
});

test("copy, clear the session's localStorage, write the copy back, flush", async (t) => {
  const base = await storageFolder(t, ["file://"]);
  const { storage, log, window } = fakeWindows(base);
  const sender = window("a");
  const purge = createLocalStorageResiduePurge({ otherAppPages: () => [sender as never], logger });
  const result = await purge(sender as never);
  assert.deepEqual(result, { purged: true, keys: 2 });
  assert.deepEqual(log, ["read:a", "clear", "write:a", "flush"]);
  assert.equal(storage.get("keep"), "ok", "every value is back");
});

test("another origin in the database: nothing is cleared", async (t) => {
  const base = await storageFolder(t, ["file://", "https://other.example"]);
  const { log, window } = fakeWindows(base);
  const sender = window("a");
  const result = await createLocalStorageResiduePurge({ otherAppPages: () => [], logger })(sender as never);
  assert.deepEqual(result, { purged: false, reason: "other-origins" });
  assert.deepEqual(log, []);
});

test("the requesting window fails to write back: another window of the same origin does it", async (t) => {
  const base = await storageFolder(t, ["file://"]);
  const { storage, log, window } = fakeWindows(base);
  let sender: ReturnType<typeof window>;
  // The sender reads, then fails (closing) when the copy is written back.
  const reading = window("a");
  const failing = window("a", true);
  sender = { ...reading, executeJavaScript: async (code: string) => (code.startsWith("JSON.stringify") ? reading.executeJavaScript(code) : failing.executeJavaScript(code)) } as never;
  const other = window("b");
  const result = await createLocalStorageResiduePurge({ otherAppPages: () => [sender as never, other as never], logger })(sender as never);
  assert.equal(result.purged, true);
  assert.deepEqual(log, ["read:a", "clear", "write:b", "flush"]);
  assert.equal(storage.get("keep"), "ok");
});

test("one purge at a time", async (t) => {
  const base = await storageFolder(t, ["file://"]);
  const { log, window } = fakeWindows(base);
  const sender = window("a");
  const purge = createLocalStorageResiduePurge({ otherAppPages: () => [sender as never], logger });
  await Promise.all([purge(sender as never), purge(sender as never)]);
  assert.deepEqual(log, ["read:a", "clear", "write:a", "flush", "read:a", "clear", "write:a", "flush"]);
});
