// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1531 privacy follow-up (specs/browser-use.md, "Attention supervision (row 1531)"): the
// restart recovery records of supervised agent tabs hold URLs, so "Clear all browser data" drops
// every record (and quarantined copies of a damaged file), "Clear cache" keeps them, and the
// Local Host's task release (archive or delete) drops that task's records only.
// Run with: pnpm exec tsx --experimental-test-module-mocks --test tests/browser-tab-recovery-privacy-clear.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const recordingSession = {
  clearCache: async () => {},
  clearStorageData: async () => {},
  cookies: { set: async () => {}, flushStore: async () => {} },
};
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      },
      on() {},
    },
    session: { fromPartition: () => recordingSession },
    BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
    shell: {},
    app: { getPath: () => tmpdir() },
    webContents: {},
  },
});

const { PlatformChannels } = await import("../packages/shared/src/channels.js");
const { registerBrowserDataIpcHandlers } = await import(
  "../packages/desktop/src/main/desktopBrowserDataIpc.js"
);
const { BrowserTabRecoveryStore } = await import(
  "../packages/desktop/src/main/browserView/browserTabRecoveryStore.js"
);
const { createSupervisedTabRecovery, setSupervisedTabRecovery, SUPERVISED_TAB_RECOVERY_FILE } =
  await import("../packages/desktop/src/main/browserView/supervisedTabRecovery.js");
type ShellRecord =
  import("../packages/desktop/src/main/browserView/browserTabRecoveryStore.js").BrowserTabShellRecord;

const logger = { info() {}, warn() {} };
registerBrowserDataIpcHandlers(logger);

function shell(tabId: string, sessionId: string, url: string, remoteSessionId?: string): ShellRecord {
  return {
    schemaVersion: 1,
    tabId,
    windowBindingId: null,
    workspaceKey: "/work/app",
    ...(remoteSessionId ? { remoteSessionId } : {}),
    sessionId,
    origin: "agent",
    lifecycle: "active",
    restoreUrl: url,
    title: "Private page",
    faviconUrl: null,
    viewport: null,
    openedAt: 1,
    lastSelectedAt: null,
    updatedAt: 1,
  };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-tab-recovery-clear-"));
  const filePath = join(directory, SUPERVISED_TAB_RECOVERY_FILE);
  const store = new BrowserTabRecoveryStore(filePath);
  const recovery = createSupervisedTabRecovery({
    filePath: () => filePath,
    isTemporaryTask: () => false,
    warn: () => {},
    store,
  });
  setSupervisedTabRecovery(recovery);
  await store.upsert(shell("tab-a", "task-1", "http://127.0.0.1:9/secret-marker-a"));
  await store.upsert(shell("tab-b", "task-2", "http://127.0.0.1:9/secret-marker-b"));
  await store.upsertPageState({
    schemaVersion: 1,
    tabId: "tab-a",
    entries: [{ url: "http://127.0.0.1:9/secret-marker-history" }],
    activeIndex: 0,
    updatedAt: 1,
  });
  return { directory, filePath, store, recovery };
}

const clear = (mode: string) =>
  handlers.get(PlatformChannels.ClearEmbeddedBrowserData)?.({}, mode) as Promise<{
    success: boolean;
  }>;

test("Clear all browser data drops every supervised tab recovery record from disk", async () => {
  const { directory, filePath, store } = await fixture();
  try {
    const quarantined = `${filePath}.corrupt-123`;
    await writeFile(quarantined, '{"restoreUrl":"http://127.0.0.1:9/secret-marker-old"}', "utf8");

    assert.deepEqual(await clear("cache"), { success: true });
    assert.match(await readFile(filePath, "utf8"), /secret-marker-a/, "Clear cache keeps records");

    assert.deepEqual(await clear("all"), { success: true });
    const snapshot = await store.readSnapshot();
    assert.deepEqual(snapshot.shells, []);
    assert.deepEqual(snapshot.pageStates, []);
    const onDisk = await readFile(filePath, "utf8");
    assert.doesNotMatch(onDisk, /secret-marker/, "no recovered URL survives on disk");
    for (const name of await readdir(directory)) {
      assert.doesNotMatch(
        await readFile(join(directory, name), "utf8"),
        /secret-marker/,
        `${name} holds no recovered URL`,
      );
    }
  } finally {
    setSupervisedTabRecovery(null);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a task release drops only that local task's records", async () => {
  const { directory, filePath, store, recovery } = await fixture();
  try {
    await store.upsert(shell("tab-r", "task-1", "http://127.0.0.1:9/remote", "remote-1"));
    await recovery.noteState({
      workspaceKey: "/work/app",
      sessionId: "task-1",
      enrolled: true,
      available: true,
      paused: false,
    });
    await recovery.forgetTasks(["task-1"]);
    const snapshot = await store.readSnapshot();
    assert.deepEqual(
      snapshot.shells.map((record) => record.tabId).sort(),
      ["tab-b", "tab-r"],
      "another task and a remote session with the same id keep theirs",
    );
    assert.deepEqual(snapshot.pageStates, [], "the released tab's page state goes with it");
    assert.doesNotMatch(await readFile(filePath, "utf8"), /secret-marker-a|secret-marker-history/);
    assert.equal(
      recovery.shouldPersistForRecovery({ origin: "agent", owner: { sessionId: "task-1" } }),
      false,
      "a released task is no longer recorded",
    );
  } finally {
    setSupervisedTabRecovery(null);
    await rm(directory, { recursive: true, force: true });
  }
});

test("recovery drops local Chromium history before persistence and on cold reads", async (t) => {
  const { directory, filePath, store } = await fixture();
  t.after(async () => {
    setSupervisedTabRecovery(null);
    await rm(directory, { recursive: true, force: true });
  });
  const record = await store.getPageState("tab-a");
  assert.ok(record);
  const signed = "orvlet-local-preview://" + "a".repeat(64) + "/source/private.html";
  const web = { ...record, entries: [{ url: "https://site.invalid/", title: "File:Project image" }] };
  await store.upsertPageState(web);
  assert.equal((await store.getPageState("tab-a"))?.entries[0]?.title, "File:Project image");
  for (const entry of [
    { url: "view-source:file:///private.html" },
    { url: "view-source:\u0001file:///private.html" },
    { url: "blob:file:///private.html" },
    { url: "filesystem:file:///private.html" },
    { url: "\u0002view-source: blOB:\u0001filesystem: fi\nle:///private.html" },
    { url: "fi\tle://localhost:80/private.html" },
    { url: "https://site.invalid/", title: "A " + signed.replace("local", "lo\ncal") },
    { url: signed }, { url: "file:///private.html" }, { url: "  file:///private.html" }, { url: "fi\tle:///private.html" }, { url: signed.replace("local", "lo\ncal") }, { url: "https://site.invalid/", title: signed }]) {
    const local = { ...record, entries: [...record.entries, entry], activeIndex: 0 };
    await store.upsertPageState(record);
    assert.equal((await store.getPageState("tab-a"))?.entries.length, 1);
    await store.upsertPageState(local);
    assert.equal(await store.getPageState("tab-a"), null);
    const clean = await readFile(filePath, "utf8");
    assert.doesNotMatch(clean, /orvlet-local-preview|private\.html/u);
    const legacy = { ...JSON.parse(clean), pageStates: [local, { ...record, tabId: "tab-b" }] };
    await writeFile(filePath, JSON.stringify(legacy));
    const restored = new BrowserTabRecoveryStore(filePath);
    assert.equal(await restored.getPageState("tab-a"), null);
    assert.equal((await restored.getPageState("tab-b"))?.entries.length, 1);
    assert.equal((await restored.readSnapshot()).shells.length, 2);
  }
});
