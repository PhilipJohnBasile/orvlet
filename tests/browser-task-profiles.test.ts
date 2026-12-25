// Per-task browser profiles (specs/browser-use.md, "Browser profiles (per task)").
// Run with: pnpm exec tsx --test tests/browser-task-profiles.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BrowserTaskProfiles,
  isAllowedEmbeddedBrowserPartition,
  isTaskBrowserPartition,
  parseReleaseRecord,
  partitionFolderName,
  resolveAgentTabPartition,
  taskBrowserPartition,
} from "../packages/desktop/src/main/browserTaskProfiles.ts";

const SHARED = "persist:orvlet-embedded-browser";

test("task partitions are named after the task id, or a hash for unusual ids", () => {
  assert.equal(taskBrowserPartition("task_123-abc"), "persist:orvlet-browser-task-task_123-abc");
  const hashed = taskBrowserPartition("Task/../ÄÖ");
  assert.match(hashed, /^persist:orvlet-browser-task-h-[0-9a-f]{40}$/);
  assert.equal(taskBrowserPartition("Task/../ÄÖ"), hashed);
  assert.equal(isTaskBrowserPartition(hashed), true);
  assert.equal(partitionFolderName(hashed), hashed.slice("persist:".length));
});

test("only the shared partition and well-formed task partitions may host a guest", () => {
  assert.equal(isAllowedEmbeddedBrowserPartition(SHARED), true);
  assert.equal(isAllowedEmbeddedBrowserPartition("persist:orvlet-browser-task-abc"), true);
  assert.equal(isAllowedEmbeddedBrowserPartition("persist:orvlet-browser-task-../x"), false);
  assert.equal(isAllowedEmbeddedBrowserPartition("persist:orvlet-browser-task-"), false);
  assert.equal(isAllowedEmbeddedBrowserPartition("persist:orvlet-artifacts"), false);
  assert.equal(isAllowedEmbeddedBrowserPartition(undefined), false);
});

test("agent tabs get a private profile unless the project shares one; user tabs are shared", () => {
  const shared = new Set(["/work/shared"]);
  assert.equal(
    resolveAgentTabPartition({
      taskId: "t1",
      projectKey: "/work/app",
      origin: "agent",
      sharedProfileProjects: shared,
    }),
    "persist:orvlet-browser-task-t1",
  );
  assert.equal(
    resolveAgentTabPartition({
      taskId: "t1",
      projectKey: "/work/shared",
      origin: "agent",
      sharedProfileProjects: shared,
    }),
    SHARED,
  );
  assert.equal(
    resolveAgentTabPartition({
      taskId: "t1",
      projectKey: "/work/app",
      origin: "user",
      sharedProfileProjects: shared,
    }),
    SHARED,
  );
});

test("the shared-profile list comes from settings and is keyed by project identity", () => {
  const profiles = new BrowserTaskProfiles({
    sessionDataPath: "/unused",
    fromPartition: () => ({ clearCache: async () => {}, clearStorageData: async () => {} }),
    logger: { info() {}, warn() {} },
  });
  profiles.setSharedProfileProjects([" remote-identity ", ""]);
  assert.equal(profiles.isSharedProfileProject("remote-identity"), true);
  assert.equal(
    profiles.partitionForTab({ sessionId: "s1", workspaceKey: "remote-identity" }, "agent"),
    SHARED,
  );
  assert.equal(
    profiles.partitionForTab({ sessionId: "s1", workspaceKey: "/same/path" }, "agent"),
    "persist:orvlet-browser-task-s1",
  );
});

test("a task partition is prepared once before its first guest", () => {
  const prepared: string[] = [];
  const profiles = new BrowserTaskProfiles({
    sessionDataPath: "/unused",
    fromPartition: () => ({ clearCache: async () => {}, clearStorageData: async () => {} }),
    prepareSession: (partition) => prepared.push(partition),
    logger: { info() {}, warn() {} },
  });
  assert.equal(profiles.preparePartition("persist:orvlet-browser-task-a"), true);
  assert.equal(profiles.preparePartition("persist:orvlet-browser-task-a"), true);
  assert.equal(profiles.preparePartition(SHARED), true);
  assert.equal(profiles.preparePartition("persist:other"), false);
  assert.deepEqual(prepared, ["persist:orvlet-browser-task-a"]);
});

test("releasing clears storage, records the folder, and startup removes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-profiles-"));
  try {
    const folder = join(root, "Partitions", "orvlet-browser-task-t1");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "Cookies"), "secret-cookie");
    const cleared: string[] = [];
    const create = () =>
      new BrowserTaskProfiles({
        sessionDataPath: root,
        fromPartition: (partition) => ({
          clearCache: async () => {},
          clearStorageData: async () => {
            cleared.push(partition);
          },
        }),
        logger: { info() {}, warn() {} },
      });
    const profiles = create();
    // A task that never used a private profile has nothing to release.
    await profiles.release(["t1", "never-used"]);
    assert.deepEqual(cleared, ["persist:orvlet-browser-task-t1"]);
    const record = parseReleaseRecord(
      await readFile(join(root, "browser-task-profiles.json"), "utf8"),
    );
    assert.deepEqual(
      record.released.map((entry) => entry.partition),
      ["persist:orvlet-browser-task-t1"],
    );
    const listed = await profiles.listReleased();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.directory, folder);
    assert.equal(listed[0]?.bytes, "secret-cookie".length);

    // Next start: the folder is removed before any window loads it.
    assert.equal(await create().removeReleasedAtStartup(), 1);
    await assert.rejects(stat(folder));
    assert.deepEqual(
      parseReleaseRecord(await readFile(join(root, "browser-task-profiles.json"), "utf8")).released,
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("storage cleanup removes only recorded folders that are not loaded", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-profiles-"));
  try {
    const loadedFolder = join(root, "Partitions", "orvlet-browser-task-live");
    const idleFolder = join(root, "Partitions", "orvlet-browser-task-idle");
    await mkdir(loadedFolder, { recursive: true });
    await mkdir(idleFolder, { recursive: true });
    const profiles = new BrowserTaskProfiles({
      sessionDataPath: root,
      fromPartition: () => ({ clearCache: async () => {}, clearStorageData: async () => {} }),
      logger: { info() {}, warn() {} },
    });
    profiles.preparePartition("persist:orvlet-browser-task-live");
    await profiles.release(["live", "idle"]);
    assert.deepEqual(await profiles.removeReleased(join(root, "Partitions", "not-recorded")), {
      removed: false,
      message: "The folder is not a released task profile.",
    });
    assert.equal((await profiles.removeReleased(loadedFolder)).removed, false);
    assert.equal((await profiles.removeReleased(idleFolder)).removed, true);
    await assert.rejects(stat(idleFolder));
    assert.ok((await stat(loadedFolder)).isDirectory());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a damaged release record is ignored instead of failing", () => {
  assert.deepEqual(parseReleaseRecord("{not json").released, []);
  assert.deepEqual(
    parseReleaseRecord(
      JSON.stringify({ released: [{ taskId: "x", partition: "persist:evil", releasedAt: 1 }] }),
    ).released,
    [],
  );
});
