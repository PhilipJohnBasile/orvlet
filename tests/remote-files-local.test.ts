// Remote Files on this Mac's disk (specs/remote-files.md): the dual-pane local compare and sync
// with trash, automatic jobs, batch rename (swaps, problems, rollback), local delete to Orvlet's
// trash, and portable profile export/import (plain and encrypted). Scratch folders only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewBatchRename } from "../packages/shared/src/index.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "orvlet-remote-files-"));
}

test("local compare and sync: preview, apply with trash, then nothing left to do", async () => {
  const dir = await scratch();
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    await mkdir(join(a, "sub"), { recursive: true });
    await mkdir(b);
    await writeFile(join(a, "one.txt"), "one\n");
    await writeFile(join(a, "sub", "two.txt"), "two\n");
    await writeFile(join(b, "one.txt"), "old one\n");
    await writeFile(join(b, "orphan.txt"), "orphan\n");
    const past = new Date(Date.now() - 3_600_000);
    await utimes(join(b, "one.txt"), past, past);
    const options = { direction: "upload" as const, deleteOrphans: true, ignore: [], conflictRule: "skip" as const };
    const plan = await service.previewSync({ sessionId: null, localRoot: a, remoteRoot: b, options });
    assert.deepEqual(plan.items.map((item) => `${item.action}:${item.path}`), ["update:one.txt", "delete:orphan.txt", "create:sub/two.txt"]);
    assert.equal(plan.summary.bytes, 8);
    const result = await service.applySync({ planId: plan.planId });
    assert.deepEqual([result.copied, result.deleted, result.errors.length], [2, 1, 0]);
    assert.equal(await readFile(join(b, "one.txt"), "utf8"), "one\n");
    assert.equal(await readFile(join(result.trash.remote!, "one.txt"), "utf8"), "old one\n", "the overwritten file is in the trash");
    assert.equal(await readFile(join(result.trash.remote!, "orphan.txt"), "utf8"), "orphan\n");
    const again = await service.previewSync({ sessionId: null, localRoot: a, remoteRoot: b, options });
    assert.equal(again.items.filter((item) => item.action !== "skip").length, 0, "the trash is ignored and copies keep their times");
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("automatic jobs run when due and only in their active hours", async () => {
  const dir = await scratch();
  let now = new Date(2026, 8, 29, 3, 0, 0).getTime();
  const service = new RemoteFilesService({ storageDir: join(dir, "store"), now: () => now });
  try {
    await mkdir(join(dir, "src"));
    await mkdir(join(dir, "dst"));
    await writeFile(join(dir, "src", "f.txt"), "x\n");
    const options = { direction: "upload" as const, deleteOrphans: false, ignore: [], conflictRule: "skip" as const };
    const job = await service.saveSyncJob({ name: "Backup", endpointId: null, localRoot: join(dir, "src"), remoteRoot: join(dir, "dst"), options, automatic: true, intervalMinutes: 30, activeHours: { start: 9, end: 17 } });
    await service.runDueJobs();
    assert.equal(existsSync(join(dir, "dst", "f.txt")), false, "3:00 is outside 9-17");
    now = new Date(2026, 8, 29, 10, 0, 0).getTime();
    await service.runDueJobs();
    assert.equal(await readFile(join(dir, "dst", "f.txt"), "utf8"), "x\n");
    assert.equal((await service.listSyncJobs()).find((item) => item.id === job.id)?.lastRun?.copied, 1);
    await writeFile(join(dir, "src", "g.txt"), "y\n");
    now += 10 * 60_000;
    await service.runDueJobs();
    assert.equal(existsSync(join(dir, "dst", "g.txt")), false, "not due again within 30 minutes");
    now += 25 * 60_000;
    await service.runDueJobs();
    assert.equal(existsSync(join(dir, "dst", "g.txt")), true);
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("batch rename: preview problems, swaps, case, and rollback on failure", async () => {
  const dir = await scratch();
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    const folder = join(dir, "files");
    await mkdir(folder);
    for (const name of ["a.txt", "b.txt", "keep.md"]) await writeFile(join(folder, name), name);
    // Swap a and b.
    const swap = { find: "^(a|b)$", replace: "X", regex: true, caseSensitive: true, counterStart: 1, counterPadding: 0, caseConversion: "none" as const, includeExtension: false };
    const swapped = previewBatchRename(["a.txt", "b.txt"], { ...swap, find: "^a$|^b$", replace: "" }, ["a.txt", "b.txt"]);
    assert.ok(swapped.items.every((item) => item.problem === "The new name is empty"), JSON.stringify(swapped));
    const duplicate = await service.previewBatchRename({ sessionId: null, folder, names: ["a.txt", "b.txt"], rule: swap });
    assert.equal(duplicate.items[0]!.problem, "Two files would get this name");
    await assert.rejects(service.applyBatchRename({ sessionId: null, folder, names: ["a.txt", "b.txt"], rule: swap }), /Two files/u);
    const collide = await service.previewBatchRename({ sessionId: null, folder, names: ["a.txt"], rule: { ...swap, find: "a", regex: false, replace: "keep", includeExtension: true } });
    assert.equal(collide.items[0]!.to, "keep.txt");
    const collideExisting = await service.previewBatchRename({ sessionId: null, folder, names: ["a.txt"], rule: { ...swap, find: "a.txt", regex: false, replace: "keep.md", includeExtension: true } });
    assert.equal(collideExisting.items[0]!.problem, "A file with this name already exists");
    // A real swap through the two-phase rename: a.txt <-> b.txt via a regex with a callback-free trick.
    const swapRule = { find: "^([ab])$", replace: "{n}", regex: true, caseSensitive: true, counterStart: 0, counterPadding: 0, caseConversion: "none" as const, includeExtension: false };
    await service.applyBatchRename({ sessionId: null, folder, names: ["b.txt", "a.txt"], rule: { ...swapRule, replace: "$1-{n}" } });
    assert.deepEqual((await readdir(folder)).sort(), ["a-1.txt", "b-0.txt", "keep.md"]);
    const upper = await service.applyBatchRename({ sessionId: null, folder, names: ["a-1.txt", "b-0.txt"], rule: { ...swapRule, find: "", replace: "", caseConversion: "upper" } });
    assert.equal(upper.renamed, 2);
    assert.deepEqual((await readdir(folder)).sort(), ["A-1.txt", "B-0.txt", "keep.md"]);
    // A true swap: 1.txt <-> 2.txt (only possible through the two-phase rename).
    const numbered = { ...swapRule, find: "^.*$", replace: "{n}", counterStart: 1 };
    await service.applyBatchRename({ sessionId: null, folder, names: ["A-1.txt", "B-0.txt"], rule: numbered });
    assert.equal(await readFile(join(folder, "1.txt"), "utf8"), "a.txt");
    await service.applyBatchRename({ sessionId: null, folder, names: ["2.txt", "1.txt"], rule: numbered });
    assert.equal(await readFile(join(folder, "1.txt"), "utf8"), "b.txt", "the names were swapped");
    assert.equal(await readFile(join(folder, "2.txt"), "utf8"), "a.txt");
    // Title case and counters with padding.
    const titled = previewBatchRename(["my holiday photo.JPG"], { ...swapRule, find: "", replace: "{name} {n}", counterStart: 7, counterPadding: 3, caseConversion: "title" }, []);
    assert.equal(titled.items[0]!.to, "My Holiday Photo 007.JPG");
    assert.match(previewBatchRename(["x"], { ...swapRule, find: "(" }, []).error ?? "", /Invalid regular expression/u);
    // Rollback: a read-only folder makes phase 1 fail, and nothing is left renamed.
    const locked = join(dir, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "f1.txt"), "1");
    await chmod(locked, 0o555);
    try {
      await assert.rejects(service.applyBatchRename({ sessionId: null, folder: locked, names: ["f1.txt"], rule: { ...swapRule, find: "f", regex: false, replace: "g" } }), /rolled back/u);
      assert.deepEqual(await readdir(locked), ["f1.txt"]);
    } finally {
      await chmod(locked, 0o755);
    }
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("local delete moves to Orvlet's trash", async () => {
  const dir = await scratch();
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    await writeFile(join(dir, "gone.txt"), "bye\n");
    const { trashPath } = await service.deleteEntry({ sessionId: null, path: join(dir, "gone.txt") });
    assert.equal(existsSync(join(dir, "gone.txt")), false);
    assert.ok(trashPath?.startsWith(join(dir, "store", "trash")));
    assert.equal(await readFile(trashPath!, "utf8"), "bye\n");
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("portable profiles: plain exports carry no secrets; encrypted exports round-trip and reject tampering", async () => {
  const dir = await scratch();
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  const other = new RemoteFilesService({ storageDir: join(dir, "other-store") });
  try {
    const sftp = await service.saveEndpoint({ name: "Build box", kind: "sftp", host: "build.internal", port: 2222, username: "ci", privateKeyPath: "~/.ssh/id_ed25519", jumpHosts: "ops@bastion.internal" });
    const dav = await service.saveEndpoint({ name: "NAS", kind: "webdav", url: "https://nas.example.org/dav/", username: "me" });
    const plain = await service.exportProfiles({ endpointIds: [sftp.id, dav.id], passwords: { [dav.id]: "nas-password" } });
    assert.equal(plain.encrypted, false);
    assert.doesNotMatch(JSON.stringify(plain), /nas-password/u, "a plain export never contains a password");
    await assert.rejects(service.exportProfiles({ endpointIds: [dav.id], password: "short" }), /at least 8/u);
    const encrypted = await service.exportProfiles({ endpointIds: [sftp.id, dav.id], password: "correct horse battery", passwords: { [dav.id]: "nas-password" } });
    const text = JSON.stringify(encrypted);
    assert.equal(encrypted.encrypted, true);
    assert.doesNotMatch(text, /nas-password|build\.internal|bastion/u, "endpoints and passwords are encrypted");
    assert.equal(encrypted.kdf?.iterations, 600_000);
    await assert.rejects(other.readProfiles({ bundle: JSON.parse(text), password: "wrong password!" }), /Wrong password/u);
    const tampered = JSON.parse(text);
    tampered.count = 5;
    await assert.rejects(other.readProfiles({ bundle: tampered, password: "correct horse battery" }), /Wrong password|modified/u);
    const read = await other.readProfiles({ bundle: JSON.parse(text), password: "correct horse battery" });
    assert.deepEqual(read.endpoints.map((endpoint) => endpoint.name), ["Build box", "NAS"]);
    assert.deepEqual(read.passwords, { [dav.id]: "nas-password" });
    const imported = await other.importProfiles({ endpoints: read.endpoints });
    assert.equal(imported.added.length, 2);
    assert.equal((await other.listEndpoints()).find((endpoint) => endpoint.name === "Build box")?.jumpHosts, "ops@bastion.internal");
    // Importing again adds copies with new ids instead of replacing.
    const twice = await other.importProfiles({ endpoints: read.endpoints });
    assert.notEqual(twice.idMap[sftp.id], sftp.id);
    assert.equal((await other.listEndpoints()).length, 4);
    assert.ok((await other.listEndpoints()).some((endpoint) => endpoint.name === "NAS (imported)"));
    await assert.rejects(other.readProfiles({ bundle: { format: "something-else" } }), /not an Orvlet connection profiles file/u);
  } finally {
    await service.dispose();
    await other.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
