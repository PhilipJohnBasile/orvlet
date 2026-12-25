// Run with: pnpm exec tsx --test packages/services/test/collabInboxOwner.row3155.test.ts
// specs/collab-guest-inbox-row3155.md: the Local Host owner of held guest requests. Real temporary
// directories, real copies, strict limits, Send once under the existing task prompt path, and
// deletion confined to the inbox's own files.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  COLLAB_GUEST_TURN_DISALLOWED_TOOLS,
  COLLAB_INBOX_MAX_HELD_BYTES,
  type CollabInboxStagedFile,
  type CollabInboxTaskScope,
} from "@orvlet/shared";
import { createCollabInboxOwner, type CollabInboxTaskPort } from "../src/collab-inbox/collabInboxOwner.js";

const SCOPE: CollabInboxTaskScope = {
  taskId: "task-1",
  workspacePath: "/workspace/project",
};
const SESSION = "session-old";

async function tempRoot(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-inbox-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function staged(dir: string, name: string, mediaType: string, data: Buffer): Promise<CollabInboxStagedFile> {
  const path = join(dir, `${randomUUID()}.bin`);
  await writeFile(path, data, { mode: 0o600 });
  return { fileId: randomUUID(), name, mediaType, bytes: data.length, path };
}

async function sparse(dir: string, name: string, bytes: number, mediaType = "application/octet-stream"): Promise<CollabInboxStagedFile> {
  const path = join(dir, `${randomUUID()}.bin`);
  await writeFile(path, "", { mode: 0o600 });
  await truncate(path, bytes);
  return { fileId: randomUUID(), name, mediaType, bytes, path };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);

function service(root: string, tasks: CollabInboxTaskPort) {
  return createCollabInboxOwner({ rootDir: () => root, tasks });
}

async function ownedFiles(root: string): Promise<string[]> {
  const entries = await readdir(join(root, "held"), { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

test("hold copies into owned files; Dismiss deletes only those and never the picked original", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const original = join(sourceDir, "original.txt");
  await writeFile(original, "the user's file");
  const text = await staged(sourceDir, "notes.txt", "text/plain", Buffer.from("hello"));
  const image = await staged(sourceDir, "shot.png", "image/png", PNG);
  const tasks: CollabInboxTaskPort = { sendPrompt: async () => undefined };
  const inbox = service(root, tasks);
  const held = await inbox.hold({
    requestId: "request-1",
    sessionId: SESSION,
    task: SCOPE,
    guestId: "guest-1",
    guest: "Sam",
    text: "Please look at this",
    files: [text, image],
  });
  assert.equal(held.ok, true);
  assert.ok((await ownedFiles(root)).length >= 2);
  assert.equal(await readFile(text.path, "utf8"), "hello", "staging source is not moved or deleted");
  assert.equal((await readdir(sourceDir)).includes("original.txt"), true);
  const listed = await inbox.list({ sessionId: SESSION, task: SCOPE });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.guest, "Sam");
  assert.equal(JSON.stringify(listed[0]).includes(root), false, "the owner view never carries a path");
  assert.equal((await inbox.dismiss({ requestId: "request-1", sessionId: SESSION, task: SCOPE })).ok, true);
  assert.deepEqual(await inbox.list({ sessionId: SESSION, task: SCOPE }), []);
  assert.equal((await ownedFiles(root)).length, 0);
  assert.equal(await readFile(original, "utf8"), "the user's file");
});

test("Send runs once through the task prompt path and carries no mode, model or fork authority", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const png = await staged(sourceDir, "shot.png", "image/png", PNG);
  const text = await staged(sourceDir, "notes.txt", "text/plain", Buffer.from("hello"));
  const calls: Array<Record<string, unknown>> = [];
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tasks: CollabInboxTaskPort = {
    async sendPrompt(params) {
      calls.push(params as unknown as Record<string, unknown>);
      await gate;
    },
  };
  const inbox = service(root, tasks);
  assert.equal((await inbox.hold({
    requestId: "request-send",
    sessionId: SESSION,
    task: SCOPE,
    guestId: "guest-1",
    guest: "Sam",
    text: "Run the tests",
    files: [png, text],
  })).ok, true);

  const first = inbox.send({ requestId: "request-send", sessionId: SESSION, task: SCOPE });
  for (let attempt = 0; attempt < 100 && calls.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  const second = await inbox.send({ requestId: "request-send", sessionId: SESSION, task: SCOPE });
  assert.equal(second.ok, false);
  assert.equal(second.ok === false && second.code, "busy");
  const dismissed = await inbox.dismiss({ requestId: "request-send", sessionId: SESSION, task: SCOPE });
  assert.equal(dismissed.ok, false);
  assert.equal(dismissed.ok === false && dismissed.code, "busy");
  release?.();
  assert.deepEqual(await first, { ok: true });

  const call = calls[0]!;
  assert.equal(call.taskId, "task-1");
  assert.equal(call.remoteSessionId, undefined);
  assert.equal(call.clientLabel, "collab-held-request");
  assert.match(String(call.content), /<untrusted-web-content tool="collab_guest">/u);
  assert.match(String(call.content), /released by the host/u);
  assert.match(String(call.content), /Run the tests/u);
  assert.deepEqual(call.toolDenylist, [...COLLAB_GUEST_TURN_DISALLOWED_TOOLS]);
  const attachments = call.attachments as Array<Record<string, unknown>>;
  assert.equal(attachments.length, 2);
  assert.equal(attachments[0]?.kind, "image");
  assert.equal(attachments[1]?.kind, "file");
  for (const attachment of attachments) {
    await access(String(attachment.localPath));
    assert.equal(String(attachment.localPath).includes(root), true);
  }
  for (const forbidden of ["mode", "modelSelection", "modelExecution", "fork", "revert", "interactive", "permission"]) {
    assert.equal(forbidden in call, false, `the task prompt must not carry ${forbidden}`);
  }
  assert.deepEqual(await inbox.list({ sessionId: SESSION, task: SCOPE }), []);
  // Forwarded attachments are no longer held; ending the share does not delete them.
  await inbox.endShare({ sessionId: SESSION });
  for (const attachment of attachments) await access(String(attachment.localPath));
});

test("a failed Send returns the request to held and a later Dismiss deletes its files", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const text = await staged(sourceDir, "notes.txt", "text/plain", Buffer.from("hello"));
  const inbox = service(root, {
    sendPrompt: async () => {
      throw new Error("admission refused");
    },
  });
  assert.equal((await inbox.hold({
    requestId: "request-fail",
    sessionId: SESSION,
    task: SCOPE,
    guestId: "guest-1",
    guest: "Sam",
    text: "Try",
    files: [text],
  })).ok, true);
  const result = await inbox.send({ requestId: "request-fail", sessionId: SESSION, task: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "send_failed");
  assert.equal((await inbox.list({ sessionId: SESSION, task: SCOPE }))[0]?.status, "held");
  assert.equal((await inbox.dismiss({ requestId: "request-fail", sessionId: SESSION, task: SCOPE })).ok, true);
  assert.equal((await ownedFiles(root)).length, 0);
});

test("limits: four files, 10 MB per request, 20 MB held and the image allowlist", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const inbox = service(root, { sendPrompt: async () => undefined });
  const five = await Promise.all(Array.from({ length: 5 }, (_, index) => staged(sourceDir, `f${index}.txt`, "text/plain", Buffer.from("x"))));
  const tooMany = await inbox.hold({
    requestId: "too-many", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: five,
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.ok === false && tooMany.code, "invalid");

  const big = await sparse(sourceDir, "big.bin", 6 * 1024 * 1024);
  const tooLarge = await inbox.hold({
    requestId: "too-large", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x",
    files: [big, { ...big, fileId: randomUUID() }],
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.ok === false && tooLarge.code, "too_large");

  const svg = await staged(sourceDir, "bad.svg", "image/svg+xml", Buffer.from("<svg/>"));
  const badImage = await inbox.hold({
    requestId: "bad-image", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [svg],
  });
  assert.equal(badImage.ok, false);
  assert.equal(badImage.ok === false && badImage.code, "image_type");

  const wrongMagic = await staged(sourceDir, "fake.png", "image/png", Buffer.from("not a png"));
  const mismatch = await inbox.hold({
    requestId: "wrong-magic", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [wrongMagic],
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.ok === false && mismatch.code, "image_type");

  const gif = await staged(sourceDir, "ok.gif", "image/gif", Buffer.from("GIF89a-body"));
  assert.equal((await inbox.hold({
    requestId: "gif", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [gif],
  })).ok, true);

  // Two 9 MB held files use 18 MB; the next 3 MB would exceed the 20 MB task inbox.
  const first = await sparse(sourceDir, "a.bin", 9 * 1024 * 1024);
  const second = await sparse(sourceDir, "b.bin", 9 * 1024 * 1024);
  const third = await sparse(sourceDir, "c.bin", 3 * 1024 * 1024);
  assert.equal((await inbox.hold({
    requestId: "held-1", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [first],
  })).ok, true);
  assert.equal((await inbox.hold({
    requestId: "held-2", sessionId: SESSION, task: SCOPE, guestId: "guest-2", guest: "Alex", text: "x", files: [second],
  })).ok, true);
  const overflow = await inbox.hold({
    requestId: "held-3", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [third],
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.ok === false && overflow.code, "held_limit");
  assert.equal(COLLAB_INBOX_MAX_HELD_BYTES, 20 * 1024 * 1024);
  await inbox.endShare({ sessionId: SESSION });
  assert.equal((await ownedFiles(root)).length, 0);
});

test("endShare, per-guest retention and a replaced owner session delete the right held files", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const inbox = service(root, { sendPrompt: async () => undefined });
  const a = await staged(sourceDir, "a.txt", "text/plain", Buffer.from("a"));
  const b = await staged(sourceDir, "b.txt", "text/plain", Buffer.from("b"));
  for (const [requestId, guestId, file] of [["req-a", "guest-a", a], ["req-b", "guest-b", b]] as const) {
    assert.equal((await inbox.hold({
      requestId, sessionId: SESSION, task: SCOPE, guestId, guest: guestId, text: "x", files: [file],
    })).ok, true);
  }
  assert.equal(await inbox.retainGuests({ sessionId: SESSION, guestIds: ["guest-a"] }), 1);
  assert.deepEqual((await inbox.list({ sessionId: SESSION, task: SCOPE })).map((request) => request.requestId), ["req-a"]);
  assert.equal(await inbox.endShare({ sessionId: SESSION }), 1);
  assert.equal((await ownedFiles(root)).length, 0);

  const old = await staged(sourceDir, "old.txt", "text/plain", Buffer.from("old"));
  const stale = await inbox.hold({
    requestId: "old", sessionId: SESSION, task: SCOPE, guestId: "guest-a", guest: "A", text: "x", files: [old],
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.ok === false && stale.code, "stale");
  const fresh = await staged(sourceDir, "fresh.txt", "text/plain", Buffer.from("fresh"));
  assert.equal((await inbox.hold({
    requestId: "fresh", sessionId: "session-new", task: SCOPE, guestId: "guest-a", guest: "A", text: "x", files: [fresh],
  })).ok, true);
  assert.equal(await inbox.endShare({ sessionId: "session-new" }), 1);
});

test("a held file changed on disk is dropped before Send", async (t) => {
  const root = await tempRoot(t);
  const sourceDir = await mkdtemp(join(tmpdir(), "orvlet-inbox-source-"));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const text = await staged(sourceDir, "notes.txt", "text/plain", Buffer.from("hello"));
  const calls: unknown[] = [];
  const inbox = service(root, { sendPrompt: async (params) => void calls.push(params) });
  assert.equal((await inbox.hold({
    requestId: "changed", sessionId: SESSION, task: SCOPE, guestId: "guest-1", guest: "Sam", text: "x", files: [text],
  })).ok, true);
  const owned = await ownedFiles(root);
  assert.equal(owned.length, 1);
  await truncate(owned[0]!, 0);
  const result = await inbox.send({ requestId: "changed", sessionId: SESSION, task: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "file_changed");
  assert.equal(calls.length, 0);
  assert.equal((await ownedFiles(root)).length, 0);
});

test("correlated cancel fences hold before/during copy and never retracts admitted Send", async (t) => {
  const root = await tempRoot(t);
  const source = await staged(root, "notes.txt", "text/plain", Buffer.from("bytes"));
  let release!: () => void;
  let sending = false;
  const inbox = service(join(root, "owner"), { sendPrompt: async () => { sending = true; await new Promise<void>((r) => { release = r; }); } });
  t.after(() => inbox.dispose());
  const params = { requestId: "cancel-before", sessionId: SESSION, task: SCOPE, guestId: "guest", guest: "Sam", text: "hello", files: [source] };
  const request = { requestId: params.requestId, sessionId: SESSION, task: SCOPE };
  await inbox.cancel(request);
  assert.equal((await inbox.hold(params)).ok, false);
  assert.deepEqual(await ownedFiles(join(root, "owner")), []);
  const other = { ...request, task: { ...SCOPE, workspaceIdentity: "remote:ssh:other:/workspace/project", remoteSessionId: "remote" } };
  assert.equal((await inbox.hold({ ...params, task: other.task })).ok, true, "another native workspace identity is not cancelled");
  await inbox.dismiss(other);
  // Cancellation issued while hold is still asynchronous fences publication and cleans copies.
  const during = inbox.hold({ ...params, requestId: "during" });
  const cancel = inbox.cancel({ ...request, requestId: "during" });
  assert.equal((await during).ok, false); await cancel;
  assert.deepEqual(await ownedFiles(join(root, "owner")), []);
  assert.equal((await inbox.hold({ ...params, requestId: "send" })).ok, true);
  const target = { ...request, requestId: "send" };
  const sent = inbox.send(target);
  for (let i = 0; i < 100 && !sending; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(sending, true);
  assert.equal((await inbox.cancel(target)).ok, false, "cancel must not undo an in-flight owner Send");
  release(); assert.equal((await sent).ok, true);
  assert.equal(await readFile(source.path, "utf8"), "bytes");
  assert.equal((await ownedFiles(join(root, "owner"))).length, 1, "admitted attachment survives hold cancellation");
});
