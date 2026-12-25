import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { projectTaskShareHistory, type TaskShareResolvedAttachments } from "../packages/shared/src/task-share-history.ts";
import { renderTaskSharePage } from "../packages/desktop/src/main/taskShare/taskSharePage.ts";
import { taskShareSnapshotSchema, type TaskShareCursor } from "../packages/shared/src/taskShare.ts";
import type { ConversationSnapshot } from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import { readPromptArtifactRange } from "../apps/orvlet-cli/packages/adapters/src/storage/stored-prompt-range.ts";
import { generateStorageKey, sealStorageFile } from "../packages/shared/src/storage-encryption.ts";
import { registerStorageKey, forgetStorageKeys } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/content-cipher.ts";
import { TaskShareController } from "../packages/desktop/src/main/taskShare/taskShareController.ts";
import { TaskShareRelay } from "../packages/desktop/src/main/taskShare/taskShareRelay.ts";
import { startTaskShareListener } from "../packages/desktop/src/main/taskShare/taskShareServer.ts";

const largeText = "Full transcript text. ".repeat(1100);
const fixture = () => ({ sessionId: "task", revision: 7, seq: 7, meta: { title: "Coverage" }, rows: {
  window: Array.from({ length: 101 }, (_, index) => ({ kind: "userInput", rowId: index + 1, entityId: `message-${index + 1}`, turnId: `turn-${index + 1}`, createdAt: 1, createdAtSeq: 1,
    origin: "realUser", text: index === 0 ? largeText : `Message ${index + 1}`,
    ...(index === 0 ? { attachments: Array.from({ length: 25 }, (_, i) => ({ ref: `orvlet-artifact://task/artifact-${i}`, fileName: `${i}.bin`, mime: "application/octet-stream", bytes: 9 * 1024 * 1024 + 7 })) } : {}) })),
} } as unknown as ConversationSnapshot);
const query = (cursor?: TaskShareCursor) => cursor ? `?cursor=${Buffer.from(JSON.stringify(cursor)).toString("base64url")}` : "";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function get(url: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(url, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (b) => chunks.push(b));
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("Download revoked")));
      response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks) }));
    });
    r.on("error", reject); r.end();
  });
}

test("row3152: exact stateless pages preserve 101 messages, long text and 25 attachment descriptors", () => {
  const snapshot = fixture();
  const texts = new Map<number, string>(); const attachments = new Set<string>();
  let cursor: TaskShareCursor | undefined; let count = 0;
  do {
    const page = taskShareSnapshotSchema.parse(projectTaskShareHistory(snapshot, "epoch", cursor));
    assert.ok(page.items.length <= 1); assert.ok(page.attachments.length <= 20);
    for (const item of page.items) if (item.kind !== "tool") { assert.ok(item.text.length <= 8000); texts.set(item.id, (texts.get(item.id) ?? "") + item.text); }
    for (const a of page.attachments) { assert.ok(!attachments.has(a.id)); attachments.add(a.id); }
    cursor = page.nextCursor ?? undefined; count++;
    assert.ok(count < 110);
  } while (cursor);
  assert.equal(texts.size, 101); assert.equal(texts.get(1), largeText); assert.equal(attachments.size, 25);
  const next = projectTaskShareHistory(snapshot, "epoch").nextCursor!;
  assert.throws(() => projectTaskShareHistory({ ...snapshot, revision: 8 }, "epoch", next), /changed/u);
  assert.throws(() => projectTaskShareHistory(snapshot, "replacement", next), /changed/u);
  assert.throws(() => projectTaskShareHistory(snapshot, "epoch", { ...next, rowId: 999 }), /valid/u);
});

test("row3152: private turns and legacy or foreign references fail closed across pages", () => {
  const s = fixture();
  s.rows.window[0] = { ...s.rows.window[0]!, privateShell: true };
  const first = projectTaskShareHistory(s, "epoch");
  assert.equal(first.items[0]?.id, 2); assert.equal(first.attachments.length, 0);
  const row = fixture().rows.window[0]!;
  assert.equal(row.kind, "userInput");
  if (row.kind !== "userInput") return;
  const copy = fixture(); copy.rows.window = [{ ...row, attachments: [
    { ref: "/tmp/private", fileName: "legacy", mime: "text/plain", bytes: 2 },
    { ref: "orvlet-artifact://other/a", fileName: "foreign", mime: "text/plain", bytes: 2 },
  ] }];
  assert.equal(projectTaskShareHistory(copy, "epoch").attachments.length, 0);
});

test("row3152: long-text page boundaries preserve Unicode and redact a secret spanning the boundary", () => {
  const s = fixture();
  const row = s.rows.window[0]!;
  if (row.kind !== "userInput") throw new Error("Expected user row");
  row.text = "x".repeat(7999) + "😀" + " sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 " + "z".repeat(9000);
  row.attachments = [];
  let cursor: TaskShareCursor | undefined; let text = "";
  do {
    const page = projectTaskShareHistory(s, "epoch", cursor);
    for (const item of page.items) if (item.kind !== "tool" && item.id === 1) {
      assert.ok(!/[\uD800-\uDBFF]$/u.test(item.text)); text += item.text;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(text, "x".repeat(7999) + "😀 [REDACTED] " + "z".repeat(9000));
});

test("row3152: complete projection redacts text, title, attachment names and tool subjects without approval or output data", () => {
  const s = fixture();
  s.meta.title = "Bearer abcdefghijklmnopqrstuvwxyz";
  s.rows.window = [{ kind: "toolCall", rowId: 1, entityId: "tool", turnId: "t", toolCallId: "call", toolName: "Read", status: "success", input: { path: "/Users/private/secret.txt" },
    output: { type: "text", text: "DO NOT SHARE TOOL OUTPUT" }, createdAt: 1, createdAtSeq: 1 } as never];
  const page = projectTaskShareHistory(s, "epoch"); const wire = JSON.stringify(page);
  assert.ok(!wire.includes("abcdefghijklmnopqrstuvwxyz")); assert.ok(!wire.includes("/Users/private")); assert.ok(!wire.includes("DO NOT SHARE TOOL OUTPUT"));
  assert.ok(!wire.includes("interaction")); assert.equal(page.items[0]?.kind, "tool");
});

test("row3152: artifact owner reconstructs >8MiB exactly in bounded plain and authenticated encrypted ranges", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-share-ranges-")); const session = join(root, "task");
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 7); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const stored = Buffer.from(`data:application/octet-stream;base64,${bytes.toString("base64")}`);
  try {
    await mkdir(session); const key = generateStorageKey(); registerStorageKey(key);
    for (const sealed of [false, true]) {
      const name = sealed ? "sealed.txt" : "plain.txt"; await writeFile(join(session, name), sealed ? sealStorageFile(key, stored) : stored);
      let offset = 0; let binding: string | undefined; const hash = createHash("sha256");
      while (offset < bytes.length) {
        const range = await readPromptArtifactRange(root, session, name, { uri: "orvlet-artifact://task/artifact", offset, limit: 512 * 1024, binding }, "text/plain");
        binding ??= range.binding; assert.equal(range.binding, binding); assert.equal(range.totalBytes, bytes.length);
        assert.ok(range.bytes.length <= 512 * 1024); hash.update(range.bytes); offset += range.bytes.length;
      }
      assert.equal(hash.digest("hex"), digest(bytes));
      await writeFile(join(session, name), sealed ? sealStorageFile(key, stored) : stored);
      await assert.rejects(readPromptArtifactRange(root, session, name, { uri: "orvlet-artifact://task/artifact", offset: 0, limit: 1, binding }, "text/plain"), /changed/u);
    }
    const tampered = sealStorageFile(key, stored); tampered[tampered.length - 1] ^= 1;
    await writeFile(join(session, "tampered"), tampered);
    await assert.rejects(readPromptArtifactRange(root, session, "tampered", { uri: "orvlet-artifact://task/artifact", offset: 0, limit: 1 }, "text/plain"));
    await symlink(join(session, "plain.txt"), join(session, "linked"));
    await assert.rejects(readPromptArtifactRange(root, session, "linked", { uri: "orvlet-artifact://task/artifact", offset: 0, limit: 1 }, "text/plain"));
  } finally { forgetStorageKeys(); await rm(root, { recursive: true, force: true }); }
});

function harness(source = fixture(), resolvedAttachments?: TaskShareResolvedAttachments) {
  const s = source; let chunks = 0; let hold: ((request: import("../packages/shared/src/taskShare.ts").TaskShareReadRequest) => Promise<void>) | undefined;
  let relay: TaskShareRelay;
  relay = new TaskShareRelay({ send(windowId, request) {
    void (async () => {
      if (hold) await hold(request);
      const page = projectTaskShareHistory(s, "epoch", request.cursor, resolvedAttachments);
      if (request.kind === "snapshot") relay.resolve(windowId, { requestId: request.requestId, outcome: "done", snapshot: page });
      else {
        const a = page.attachments.find((a) => a.id === request.attachmentId);
        if (!a || a.available === false || a.bytes === undefined) {
          return relay.resolve(windowId, { requestId: request.requestId, outcome: "unavailable" });
        }
        const totalBytes = a.bytes;
        const offset = request.offset ?? 0; const size = Math.min(512 * 1024, totalBytes - offset);
        chunks++;
        relay.resolve(windowId, { requestId: request.requestId, outcome: "done", bytesBase64: Buffer.alloc(size, 77).toString("base64"),
          totalBytes, binding: "fixed-stored-artifact", nextOffset: offset + size < totalBytes ? offset + size : null });
      }
    })(); return true;
  } });
  const controller = new TaskShareController({ relay, now: () => 1, startListener: startTaskShareListener, logger: { info() {}, warn() {} } });
  return { controller, get chunks() { return chunks; }, setHold(fn: ((request: import("../packages/shared/src/taskShare.ts").TaskShareReadRequest) => Promise<void>) | undefined) { hold = fn; } };
}

test("row3152: real loopback walks every history page and streams >8MiB, then revocation denies continuation", async () => {
  const h = harness();
  try {
    const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
    const link = state.shares[0]!; let cursor: TaskShareCursor | undefined; let texts = ""; let count = 0;
    do {
      const reply = await get(`${link.url}/transcript.json${query(cursor)}`); assert.equal(reply.status, 200);
      const page = taskShareSnapshotSchema.parse(JSON.parse(reply.body.toString()));
      texts += page.items.map((i) => i.kind === "tool" ? "" : i.text).join(""); count += page.items.filter((i) => i.id > 1).length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.ok(texts.startsWith(largeText)); assert.equal(count, 100);
    const first = projectTaskShareHistory(fixture(), "epoch");
    const download = await get(`${link.url}/attachments/r1-0${query(first.cursor)}`);
    assert.equal(download.status, 200); assert.equal(download.body.length, 9 * 1024 * 1024 + 7);
    assert.equal(digest(download.body), digest(Buffer.alloc(download.body.length, 77))); assert.equal(h.chunks, 19);
    await h.controller.revoke(link.id, 1);
    await assert.rejects(get(`${link.url}/transcript.json${query(first.nextCursor!)}`));
  } finally { await h.controller.shutdown(); }
});

for (const action of ["revoke", "window", "shutdown"] as const) test(`row3152: ${action} denies a held continuation or download result`, async () => {
  const h = harness();
  const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
  const link = state.shares[0]!; let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; }); let entered!: () => void;
  const arrival = new Promise<void>((resolve) => { entered = resolve; });
  h.setHold(async () => { entered(); await gate; });
  const pending = get(`${link.url}/attachments/r1-0${query(projectTaskShareHistory(fixture(), "epoch").cursor)}`).catch(() => null);
  await arrival;
  const stop = action === "revoke" ? h.controller.revoke(link.id, 1) : action === "window" ? h.controller.forgetWindow(1) : h.controller.shutdown();
  release(); await stop;
  const reply = await pending; assert.ok(!reply || reply.status !== 200); assert.equal(h.chunks, 0);
  await h.controller.shutdown();
});

for (const action of ["revoke", "window", "shutdown"] as const) test(`row3152: ${action} aborts a download after its first bounded chunk`, async () => {
  const h = harness();
  const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
  const link = state.shares[0]!; let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const arrival = new Promise<void>((resolve) => { entered = resolve; });
  h.setHold(async (request) => { if (request.kind === "attachment" && (request.offset ?? 0) > 0) { entered(); await gate; } });
  const pending = get(`${link.url}/attachments/r1-0${query(projectTaskShareHistory(fixture(), "epoch").cursor)}`).catch(() => null);
  await arrival; assert.equal(h.chunks, 1);
  const stop = action === "revoke" ? h.controller.revoke(link.id, 1) : action === "window" ? h.controller.forgetWindow(1) : h.controller.shutdown();
  await stop; release(); assert.equal(await pending, null);
  await h.controller.shutdown();
});

test("row3152: an unavailable legacy descriptor has no link, no target and a 404", async () => {
  const source = fixture();
  const row = source.rows.window[0]!;
  if (row.kind !== "userInput") throw new Error("Expected user row");
  row.attachments = [{ ref: "/Users/owner/legacy.png", fileName: "legacy.png", mime: "image/png", bytes: 9999 }];
  const resolved: TaskShareResolvedAttachments = new Map([["r1-0", { available: false, bytes: 9999 }]]);
  const page = projectTaskShareHistory(source, "epoch", undefined, resolved);
  assert.deepEqual(page.attachments, [{ id: "r1-0", fileName: "legacy.png", mime: "image/png", bytes: 9999, available: false }]);
  const html = renderTaskSharePage(page, "/s/capability");
  assert.equal(html.includes("/attachments/r1-0"), false);
  assert.match(html, /no stored sharing copy is available/u);
  assert.equal(html.includes("/Users/owner"), false);
  const h = harness(source, resolved);
  try {
    const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
    const link = state.shares[0]!;
    const data = await get(`${link.url}/transcript.json`);
    assert.equal(data.status, 200);
    assert.equal((JSON.parse(data.body.toString()).attachments[0] as { available?: boolean }).available, false);
    assert.equal((await get(`${link.url}/attachments/r1-0`)).status, 404);
  } finally { await h.controller.shutdown(); }
});

test("row3152: a prepared artifact advertises and delivers its actual decoded size", async () => {
  const source = fixture();
  const row = source.rows.window[0]!;
  if (row.kind !== "userInput") throw new Error("Expected user row");
  row.attachments = [{ ref: "orvlet-artifact://task/stored", fileName: "resized.png", mime: "image/png", bytes: 9999 }];
  const resolved: TaskShareResolvedAttachments = new Map([["r1-0", {
    available: true, bytes: 4, provenance: "stored", prepared: true,
  }]]);
  const page = projectTaskShareHistory(source, "epoch", undefined, resolved);
  assert.equal(page.attachments[0]?.bytes, 4);
  assert.equal(page.attachments[0]?.prepared, true);
  assert.match(renderTaskSharePage(page, "/s/capability"), /prepared copy/u);
  const h = harness(source, resolved);
  try {
    const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
    const link = state.shares[0]!;
    const download = await get(`${link.url}/attachments/r1-0`);
    assert.equal(download.status, 200);
    assert.equal(download.body.length, 4, "the descriptor and the served bytes agree");
  } finally { await h.controller.shutdown(); }
});

test("row3152: grants distinguish remote sessions at the same workspace identity and path", async () => {
  const h = harness();
  try {
    const scope = { workspace: "remote:ssh:host:22:user:/same/path", remote: true, taskId: "task", title: "Remote" };
    const first = await h.controller.create({ ...scope, remoteSessionId: "connection-1" }, 1);
    const second = await h.controller.create({ ...scope, remoteSessionId: "connection-2" }, 1);
    assert.equal(second.shares.length, 2); assert.notEqual(first.shares[0]?.id, second.shares[1]?.id);
    assert.deepEqual(second.shares.map((s) => s.remoteSessionId), ["connection-1", "connection-2"]);
  } finally { await h.controller.shutdown(); }
});

test("row3403: the read-only HTML and JSON routes expose text without imported authority or recipes", async () => {
  const source = fixture();
  const foreign = {
    toolApprovals: { "Bash(*)": "allow" }, allowedTools: ["Write(*)"], permissionMode: "bypassPermissions",
    recipe: { template: "RECIPE-FOREIGN {{cmd}}", values: { cmd: "EXEC-FOREIGN" }, retry: { max: 42 } },
    containerId: "CONTAINER-FOREIGN", providerSessionId: "PROVIDER-FOREIGN",
  };
  Object.assign(source, foreign);
  Object.assign(source.meta, foreign);
  const text = "Earlier request with literal {{cmd}} stays inert.";
  source.rows.window = [{ ...source.rows.window[1]!, text, ...foreign } as never];
  const h = harness(source);
  try {
    const state = await h.controller.create({ workspace: "/synthetic", remote: false, taskId: "task", title: "Coverage" }, 1);
    const link = state.shares[0]!;
    for (const path of ["", "/transcript.json"]) {
      const response = await get(link.url + path);
      assert.equal(response.status, 200);
      const body = response.body.toString();
      assert.ok(body.includes(text), "shared text survives without template expansion");
      assert.doesNotMatch(body, /-FOREIGN|toolApprovals|allowedTools|permissionMode|bypassPermissions|Bash\(\*\)|recipeValues|providerSessionId|containerId/u);
      if (path) assert.equal(taskShareSnapshotSchema.parse(JSON.parse(body)).items.length, 1);
    }
  } finally { await h.controller.shutdown(); }
});
