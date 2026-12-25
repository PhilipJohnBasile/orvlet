// Run with: pnpm exec tsx --test packages/services/test/activityLedgerService.row2784.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletTaskIndexTerminalEvent } from "../src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { createActivityLedgerService, type ActivityLedgerFileSystem } from "../src/activity-ledger/activityLedgerService.ts";
import { auditKeyIdOf, verifyAuditSignature } from "../src/audit/auditSigningKey.ts";
import { bash, createFakeHistoryAgent, userMessage, assistantMessage } from "./historyHostFakes.ts";

const session = {
  sessionId: "ses_1",
  title: "t",
  createdAt: 1,
  updatedAt: 2,
  messages: [
    userMessage("u1", "update upload", 1),
    assistantMessage([
      { type: "tool", tool: "Edit", callId: "c1", state: { status: "completed", input: { file_path: "src/upload.ts" } } },
      { type: "tool", tool: "WebFetch", callId: "c2", state: { status: "completed", input: { url: "https://example.com/doc?token=zz" } } },
      bash("pnpm test", "completed"),
    ]),
  ],
};

async function setup(t: test.TestContext, extra: { maxEntries?: number; fileSystem?: ActivityLedgerFileSystem } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = new Emitter<OrvletTaskIndexTerminalEvent>();
  const pair = generateKeyPairSync("ed25519");
  const publicKeyDer = pair.publicKey.export({ format: "der", type: "spki" });
  const privateKeyDer = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const keys = {
    get: async () => ({ backend: "software-ed25519" as const, keyId: auditKeyIdOf(publicKeyDer), privateKeyDer, publicKeyDer, retired: [] }),
    sign: async () => {
      throw new Error("not used");
    },
  };
  const filePath = join(dir, "activity-ledger.jsonl");
  const service = createActivityLedgerService({ filePath, terminalEvents: events.event, agent: createFakeHistoryAgent([session], []) as never, keys: keys as never, ...extra });
  t.after(() => service.dispose());
  const finish = async (remote = false) => {
    events.fire({ target: { workspacePath: "/w", sessionId: "ses_1", ...(remote ? { remoteSessionId: "r1" } : {}) }, kind: "turn.completed", phase: "completedSuccess" } as never);
    await service.whenIdle();
  };
  return { service, finish, filePath, publicKeyDer };
}

test("a finished turn is recorded once, searchable by text and kind, with the query and bodies stripped", async (t) => {
  const { service, finish, filePath } = await setup(t);
  await finish();
  await finish();
  const all = await service.listActivity();
  assert.equal(all.total, 3, "file, page and command; the repeated turn adds nothing");
  assert.deepEqual((await service.listActivity({ kind: "page" })).entries.map((entry) => entry.subject), ["example.com/doc"]);
  assert.equal((await service.listActivity({ text: "upload" })).total, 1);
  assert.doesNotMatch(await readFile(filePath, "utf8"), /token=zz/u);
});

test("a remote task is never recorded", async (t) => {
  const { service, finish } = await setup(t);
  await finish(true);
  assert.equal((await service.listActivity()).total, 0);
});

test("the export is signed by the audit key, verifies, and fails verification once changed; forget removes the record", async (t) => {
  const { service, finish, publicKeyDer } = await setup(t);
  await finish();
  const exported = await service.exportActivity({ kind: "file" });
  assert.equal(exported.count, 1);
  assert.equal(verifyAuditSignature(publicKeyDer, exported.hashHex, exported.signatureBase64), true);
  const { createHash } = await import("node:crypto");
  assert.equal(createHash("sha256").update(exported.text).digest("hex"), exported.hashHex);
  assert.notEqual(createHash("sha256").update(exported.text.replace("upload", "uploaX")).digest("hex"), exported.hashHex);
  const [entry] = (await service.listActivity()).entries;
  assert.deepEqual(await service.forgetActivity({ entryId: entry!.id }), { removed: true });
  assert.equal((await service.listActivity()).total, 2);
  assert.deepEqual(await service.forgetActivity({ entryId: "nope" }), { removed: false });
});

function countingFileSystem(): { fileSystem: ActivityLedgerFileSystem; reads: () => number } {
  let reads = 0;
  const real = nodeFs as unknown as ActivityLedgerFileSystem;
  return {
    reads: () => reads,
    fileSystem: {
      ...real,
      readFile: async (path, encoding) => {
        reads += 1;
        return real.readFile(path, encoding);
      },
      appendFile: (path, data, options) => real.appendFile(path, data, options),
      writeFile: (path, data, options) => real.writeFile(path, data, options),
      rename: (from, to) => real.rename(from, to),
      rm: (path, options) => real.rm(path, options),
      stat: (path, options) => real.stat(path, options),
    },
  };
}

function fakeEntry(index: number) {
  return {
    id: `old-${index}`,
    at: index,
    taskId: "ses_old",
    workspaceKey: "/w",
    kind: "command",
    tool: "Bash",
    summary: `Ran old ${index}`,
    subject: `old ${index}`,
    undo: { kind: "none", note: "n" },
  };
}

test("consecutive lists read the file once; an append by another Host is seen on the next call", async (t) => {
  const counter = countingFileSystem();
  const { service, finish, filePath } = await setup(t, { fileSystem: counter.fileSystem });
  await finish();
  const readsAfterRecord = counter.reads();
  assert.equal((await service.listActivity()).total, 3);
  assert.equal((await service.listActivity()).total, 3);
  assert.equal(counter.reads(), readsAfterRecord, "the record kept the parsed file; the lists read nothing");
  await appendFile(filePath, `${JSON.stringify(fakeEntry(1))}\n`);
  assert.equal((await service.listActivity()).total, 4, "the external append changed the size, so the file is read again");
  assert.equal(counter.reads(), readsAfterRecord + 1);
  assert.equal((await service.listActivity()).total, 4);
  assert.equal(counter.reads(), readsAfterRecord + 1);
});

test("forget invalidates the cache and rewrites the file in one rename", async (t) => {
  const { service, finish, filePath } = await setup(t);
  await finish();
  const [entry] = (await service.listActivity()).entries;
  assert.deepEqual(await service.forgetActivity({ entryId: entry!.id }), { removed: true });
  assert.equal((await service.listActivity()).total, 2);
  assert.equal((await readFile(filePath, "utf8")).trim().split("\n").length, 2);
  const leftovers = (await nodeFs.readdir(join(filePath, ".."))).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
  assert.deepEqual(leftovers, [], "no temporary file or lock remains");
});

test("a ledger past its limit is trimmed on disk to the newest entries after a record", async (t) => {
  const { service, finish, filePath } = await setup(t, { maxEntries: 5 });
  await writeFile(filePath, `${Array.from({ length: 10 }, (_, index) => JSON.stringify(fakeEntry(index))).join("\n")}\n`, { mode: 0o600 });
  await finish();
  const lines = (await readFile(filePath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 5, "trimmed to maxEntries");
  const ids = lines.map((line) => (JSON.parse(line) as { id: string }).id);
  assert.deepEqual(ids.slice(0, 2), ["old-8", "old-9"], "the oldest entries are dropped");
  assert.equal(ids.slice(2).filter((id) => !id.startsWith("old-")).length, 3, "the new turn's entries are kept");
  assert.equal((await service.listActivity()).total, 5);
  assert.equal(((await nodeFs.stat(filePath)).mode & 0o777).toString(8), "600");
});

test("a ledger within the trim margin is appended to, not rewritten", async (t) => {
  const { finish, filePath } = await setup(t, { maxEntries: 100 });
  await writeFile(filePath, `${JSON.stringify(fakeEntry(0))}\n`, { mode: 0o600 });
  const before = await nodeFs.stat(filePath);
  await finish();
  const after = await nodeFs.stat(filePath);
  assert.equal(after.ino, before.ino, "same file, appended in place");
  assert.equal((await readFile(filePath, "utf8")).trim().split("\n").length, 4);
});
