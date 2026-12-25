import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileService } from "../src/file/fileService.js";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";

for (const first of ["link", "left"] as const) {
  test(`readdir keeps symlink parents and ordinary paths distinct when ${first} starts first`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-directory-identity-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const left = join(root, "left");
    const right = join(root, "right");
    await mkdir(left);
    await mkdir(join(right, "sub"), { recursive: true });
    await symlink(join(right, "sub"), join(left, "link"));
    await writeFile(join(left, "same"), "left");
    await writeFile(join(right, "same"), "right");
    const parent = left + "/link/..";
    const a = createFileService();
    const b = createFileService();
    t.after(async () => { await a.disposeAllAndWait(); await b.disposeAllAndWait(); });
    const order = first === "link" ? [parent, left] : [left, parent];
    const [one, two] = await Promise.all([a.readdir({ path: order[0]! }), b.readdir({ path: order[1]! })]);
    const [viaLink, direct] = first === "link" ? [one, two] : [two, one];
    assert.deepEqual(viaLink.map((row) => row.name), ["sub", "same"]);
    assert.deepEqual(direct.map((row) => row.name), ["link", "same"]);
    assert.equal(await readFile(viaLink[1]!.path, "utf8"), "right");
    assert.equal(await readFile(direct[1]!.path, "utf8"), "left");
    // A settled read must still report the physical child path on a later call.
    assert.equal((await b.readdir({ path: parent }))[1]?.path, join(right, "same"));
    const parkingAdmission = createWorktreeParkingAdmission();
    const guarded = createFileService({ parkingAdmission });
    const exclusive = parkingAdmission.acquireExclusive({ workspacePath: right });
    try {
      await assert.rejects(guarded.readdir({ path: parent }), /in use or reserved/u);
    } finally {
      exclusive.release();
      await guarded.disposeAllAndWait();
    }
  });
}

test("a nonexistent component cannot piggyback on a successful directory read", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-directory-missing-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = createFileService();
  t.after(() => service.disposeAllAndWait());
  const valid = service.readdir({ path: root });
  await assert.rejects(service.readdir({ path: root + "/missing/.." }), { code: "ENOENT" });
  assert.deepEqual(await valid, []);
});

test("empty input cannot inherit a concurrent listing of the working directory", async (t) => {
  const service = createFileService({
    async readdirEntries(path) {
      if (!path) throw new Error("empty path");
      return [];
    },
  });
  t.after(() => service.disposeAllAndWait());
  const valid = service.readdir({ path: process.cwd() });
  await assert.rejects(service.readdir({ path: "" }), /empty path/u);
  assert.deepEqual(await valid, []);
});

test("late physical worktree admission releases its permit without starting an expired read", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-directory-deadline-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "child"));
  const parent = join(root, "child") + "/..";
  let now = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const released: string[] = [];
  const reads: string[] = [];
  const service = createFileService({
    parkingAdmission: {
      async acquireUse({ workspacePath }) {
        if (workspacePath === root) { started(); await pending; }
        return { release: () => { released.push(workspacePath); } };
      },
    },
    now: () => now,
    stalledDirectoryReadThresholdMs: 10_000,
    async readdirEntries(path) { reads.push(path); return []; },
  });
  t.after(() => service.disposeAllAndWait());
  const timedOut = assert.rejects(service.readdir({ path: parent }), /timed out/u);
  await waiting;
  now = 10_001;
  await service.readdir({ path: join(root, "child") });
  await timedOut;
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, [join(root, "child")]);
  assert.deepEqual(released.sort(), [root, parent, join(root, "child")].sort());
});
