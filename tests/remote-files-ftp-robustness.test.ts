// Run with: pnpm exec tsx --test tests/remote-files-ftp-robustness.test.ts
// FTP connections that go idle, slow or wrong (specs/remote-files.md, "FTP"): keepalive against a
// server idle timeout, a download slower than the reply timeout, reconnection on the next action
// with the state shown, truncated downloads that must fail, replacing a file when the rename into
// place is refused, hostile replies, and the review probes: J (a download refused before any data),
// A (commands after a cancelled download), D (commands after a failed upload) and F (a NOOP answered
// twice), plus listings without sizes and a leftover aside copy. The in-test FTP server (tests/support/testFtpServer.ts)
// plays each server; the timeouts are shortened (the reviewer's 31 s idle and 34 s download probes,
// scaled to about a second).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Readable } from "node:stream";
import { FtpFileSystem } from "../packages/server/src/remote/files/ftpFileSystem.ts";
import { copyFileBetween, LocalFileSystem } from "../packages/server/src/remote/files/fileSystems.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { startTestFtpServer } from "./support/testFtpServer.ts";

const TIMEOUTS = { keepaliveMs: 150, replyTimeoutMs: 400, dataIdleTimeoutMs: 2_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(
  serverOptions: Omit<Parameters<typeof startTestFtpServer>[0], "root">,
  timeouts: Partial<typeof TIMEOUTS> = {},
  serviceOptions: Partial<ConstructorParameters<typeof RemoteFilesService>[0]> = {},
) {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-ftp-probe-"));
  const root = join(scratch, "server");
  await mkdir(root);
  const server = await startTestFtpServer({ root, user: "me", password: "ftp-pass", ...serverOptions });
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files"), ftpTimeouts: { ...TIMEOUTS, ...timeouts }, ...serviceOptions });
  const endpoint = await service.saveEndpoint({ name: "NAS", kind: "ftp", host: server.host, port: server.port, username: "me" });
  const session = await service.connect({ endpointId: endpoint.id, password: "ftp-pass" });
  const status = async () => (await service.listSessions()).find((item) => item.sessionId === session.sessionId);
  const cleanup = async () => {
    await service.dispose();
    await server.stop();
    await rm(scratch, { recursive: true, force: true });
  };
  return { scratch, root, server, service, sid: session.sessionId, status, cleanup };
}

async function waitFor(predicate: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await predicate()) return;
    await sleep(20);
  }
  assert.fail(label);
}

test("an idle FTP connection is kept alive past the server's idle timeout", { timeout: 30_000 }, async () => {
  const ctx = await setup({ idleTimeoutMs: 600 });
  try {
    await writeFile(join(ctx.root, "a.txt"), "a\n");
    await sleep(1_300); // more than twice the server's idle timeout
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["a.txt"]);
    assert.equal(ctx.server.connections(), 1, "the first connection is still in use");
    assert.ok(ctx.server.commands.filter((line) => line === "NOOP").length >= 3, "NOOP kept it alive");
    assert.equal((await ctx.status())?.status, "connected");
  } finally {
    await ctx.cleanup();
  }
});

test("a download slower than the reply timeout completes", { timeout: 30_000 }, async () => {
  const ctx = await setup({ slowRetrChunkDelayMs: 60 });
  try {
    const content = Buffer.alloc(16 * 1024, 7); // 16 chunks, about a second: more than twice the reply timeout
    await writeFile(join(ctx.root, "slow.bin"), content);
    const downloads = join(ctx.scratch, "downloads");
    await mkdir(downloads);
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "download", sources: ["/slow.bin"], destinationFolder: downloads, conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    const [transfer] = await ctx.service.listTransfers();
    assert.equal(transfer?.state, "done", JSON.stringify(transfer));
    assert.deepEqual(await readFile(join(downloads, "slow.bin")), content);
    assert.equal(ctx.server.connections(), 1);
  } finally {
    await ctx.cleanup();
  }
});

test("a data connection that goes quiet fails the download", { timeout: 30_000 }, async () => {
  const ctx = await setup({ slowRetrChunkDelayMs: 400 }, { dataIdleTimeoutMs: 150 });
  try {
    await writeFile(join(ctx.root, "stall.bin"), Buffer.alloc(4 * 1024, 1));
    const downloads = join(ctx.scratch, "downloads");
    await mkdir(downloads);
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "download", sources: ["/stall.bin"], destinationFolder: downloads, conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    const [transfer] = await ctx.service.listTransfers();
    assert.equal(transfer?.state, "failed");
    assert.match(transfer?.error ?? "", /sent nothing/u);
    assert.deepEqual(await readdir(downloads), [], "nothing is left on this Mac");
  } finally {
    await ctx.cleanup();
  }
});

test("a lost FTP connection shows reconnecting and the next action reconnects", { timeout: 30_000 }, async () => {
  const ctx = await setup({});
  try {
    await writeFile(join(ctx.root, "b.txt"), "b\n");
    ctx.server.dropConnections();
    await waitFor(async () => (await ctx.status())?.status === "reconnecting", "the view shows reconnecting");
    assert.match((await ctx.status())?.statusDetail ?? "", /next action reconnects/u);
    assert.equal(ctx.server.connections(), 1, "nothing reconnects in the background");
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["b.txt"]);
    assert.equal(ctx.server.connections(), 2);
    assert.equal(ctx.server.commands.filter((line) => line === "USER me").length, 2, "the stored credentials were used");
    assert.equal((await ctx.status())?.status, "connected");

    // A reconnection that fails shows failed with the reason.
    ctx.server.dropConnections();
    await waitFor(async () => (await ctx.status())?.status === "reconnecting", "reconnecting again");
    await ctx.server.stop();
    await assert.rejects(ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" }));
    assert.equal((await ctx.status())?.status, "failed");
    assert.match((await ctx.status())?.statusDetail ?? "", /Could not reconnect/u);
  } finally {
    await ctx.cleanup();
  }
});

test("a truncated download fails instead of being saved as complete", { timeout: 30_000 }, async () => {
  for (const finalReply of ["226 Done", "426 Connection closed; transfer aborted", "451 Local error"]) {
    const ctx = await setup({ truncateRetr: { path: "/big.bin", finalReply } });
    try {
      await writeFile(join(ctx.root, "big.bin"), Buffer.alloc(8 * 1024, 3));
      const downloads = join(ctx.scratch, "downloads");
      await mkdir(downloads);
      await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "download", sources: ["/big.bin"], destinationFolder: downloads, conflict: "overwrite" });
      await ctx.service.waitForTransfers();
      const [transfer] = await ctx.service.listTransfers();
      assert.equal(transfer?.state, "failed", `${finalReply}: ${JSON.stringify(transfer)}`);
      assert.match(transfer?.error ?? "", finalReply.startsWith("226") ? /cut short: 4096 of 8192 bytes/u : /FTP downloading \/big\.bin failed: 4\d\d/u);
      assert.deepEqual(await readdir(downloads), [], `${finalReply}: no file and no partial file on this Mac`);
    } finally {
      await ctx.cleanup();
    }
  }
});

test("replacing a file keeps the old one when the rename into place is refused", { timeout: 30_000 }, async () => {
  // Refused once: the old file is put back and the upload is removed.
  const refusals = new Map([["/doc.txt", 1]]);
  const ctx = await setup({ refuseRntoTo: refusals });
  try {
    await writeFile(join(ctx.root, "doc.txt"), "old\n");
    const local = join(ctx.scratch, "local");
    await mkdir(local);
    await writeFile(join(local, "doc.txt"), "new\n");
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "upload", sources: [join(local, "doc.txt")], destinationFolder: "/", conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    let [transfer] = await ctx.service.listTransfers();
    assert.equal(transfer?.state, "failed");
    assert.equal(await readFile(join(ctx.root, "doc.txt"), "utf8"), "old\n", "the old file is back");
    assert.deepEqual(await readdir(ctx.root), ["doc.txt"], "the upload and the aside copy are gone");

    // Refused twice (into place, then the restore): both files are kept and the error names them.
    refusals.set("/doc.txt", 2);
    await ctx.service.clearFinishedTransfers();
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "upload", sources: [join(local, "doc.txt")], destinationFolder: "/", conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    [transfer] = await ctx.service.listTransfers();
    assert.equal(transfer?.state, "failed");
    assert.match(transfer?.error ?? "", /could not be put back: it is at \/\.doc\.txt\.orvlet-partial-replaced-\w+, and the new file at \/\.doc\.txt\.orvlet-partial-\w+/u);
    const names = await readdir(ctx.root);
    const aside = names.find((name) => name.includes("orvlet-partial-replaced"))!;
    const upload = names.find((name) => name.includes("orvlet-partial-") && !name.includes("replaced"))!;
    assert.equal(await readFile(join(ctx.root, aside), "utf8"), "old\n");
    assert.equal(await readFile(join(ctx.root, upload), "utf8"), "new\n");
    assert.equal(existsSync(join(ctx.root, "doc.txt")), false);

    // A normal replace: the new file is in place and nothing else is left.
    await rm(join(ctx.root, aside));
    await rm(join(ctx.root, upload));
    await writeFile(join(ctx.root, "doc.txt"), "old\n");
    await ctx.service.clearFinishedTransfers();
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "upload", sources: [join(local, "doc.txt")], destinationFolder: "/", conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    [transfer] = await ctx.service.listTransfers();
    assert.equal(transfer?.state, "done", JSON.stringify(transfer));
    assert.equal(await readFile(join(ctx.root, "doc.txt"), "utf8"), "new\n");
    assert.deepEqual(await readdir(ctx.root), ["doc.txt"]);
  } finally {
    await ctx.cleanup();
  }
});

test("a hostile server's oversized replies close the connection", { timeout: 30_000 }, async () => {
  // An 8 KiB line right after the first PWD reply: the connection is lost while connecting, so the
  // connect fails with the reason (or, if the line arrives after the connect finished, the session
  // shows the loss). Either way nothing is left half-open.
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-ftp-hostile-"));
  const root = join(scratch, "server");
  await mkdir(root);
  const server = await startTestFtpServer({ root, user: "me", password: "ftp-pass", hostileAfterPwd: `${"x".repeat(9 * 1024)}\r\n` });
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files"), ftpTimeouts: TIMEOUTS });
  try {
    const endpoint = await service.saveEndpoint({ name: "NAS", kind: "ftp", host: server.host, port: server.port, username: "me" });
    const outcome = await service.connect({ endpointId: endpoint.id, password: "ftp-pass" }).then(
      (session) => ({ session }),
      (error: Error) => ({ error }),
    );
    if ("error" in outcome) {
      assert.match(outcome.error.message, /lost while connecting: .*longer than 8 KiB/u);
      assert.deepEqual(await service.listSessions(), [], "no session is left behind");
    } else {
      const sid = outcome.session.sessionId;
      await waitFor(async () => (await service.listSessions()).find((item) => item.sessionId === sid)?.status === "reconnecting", "the loss is shown");
      assert.match((await service.listSessions())[0]?.statusDetail ?? "", /longer than 8 KiB/u);
    }
  } finally {
    await service.dispose();
    await server.stop();
    await rm(scratch, { recursive: true, force: true });
  }

  // A 1,001-line answer to NOOP closes the connection; the next action reconnects.
  const manyLines = await setup({ noopReply: `200-start\r\n${"line\r\n".repeat(1_001)}200 end` });
  try {
    await waitFor(async () => (await manyLines.status())?.status === "reconnecting", "the long reply closes the connection");
    assert.match((await manyLines.status())?.statusDetail ?? "", /longer than 1,000 lines/u);
    await manyLines.service.listDirectory({ sessionId: manyLines.sid, path: "/" });
    assert.equal(manyLines.server.connections(), 2);
  } finally {
    await manyLines.cleanup();
  }
});

test("probe J: a download refused before any data fails its promise and never crashes the Host", { timeout: 30_000 }, async () => {
  const ctx = await setup({});
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    await writeFile(join(ctx.root, "real.txt"), "real\n");
    await mkdir(join(ctx.root, "folder"));
    const fs = await FtpFileSystem.open({ host: ctx.server.host, port: ctx.server.port, username: "me", password: "ftp-pass", timeouts: TIMEOUTS });
    try {
      await assert.rejects(fs.openRead("/missing.txt"), /FTP downloading \/missing\.txt failed: 550/u);
      await assert.rejects(fs.openRead("/folder"), /is not a file/u);
      // The same connection still answers correctly afterwards.
      const stream = await fs.openRead("/real.txt");
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      assert.equal(Buffer.concat(chunks).toString(), "real\n");
    } finally {
      fs.close();
    }
    await sleep(50);
    assert.deepEqual(uncaught, [], "no uncaught stream error");
  } finally {
    process.off("uncaughtException", onUncaught);
    await ctx.cleanup();
  }
});

test("probe A: after a cancelled download, the next commands get their own replies", { timeout: 30_000 }, async () => {
  const ctx = await setup({ slowRetrChunkDelayMs: 100 });
  try {
    await writeFile(join(ctx.root, "slow.bin"), Buffer.alloc(20 * 1024, 5));
    await writeFile(join(ctx.root, "other.txt"), "other\n");
    const downloads = join(ctx.scratch, "downloads");
    await mkdir(downloads);
    const [transfer] = await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "download", sources: ["/slow.bin"], destinationFolder: downloads, conflict: "overwrite" }).then(async () => ctx.service.listTransfers());
    await waitFor(async () => ((await ctx.service.listTransfers())[0]?.bytesDone ?? 0) > 0, "the download started");
    await ctx.service.cancelTransfer({ transferId: transfer!.id });
    await ctx.service.waitForTransfers();
    assert.equal((await ctx.service.listTransfers())[0]?.state, "cancelled");
    // The late 226/426 of the cancelled RETR must not answer these.
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["other.txt", "slow.bin"]);
    await ctx.service.makeDirectory({ sessionId: ctx.sid, path: "/made" });
    assert.ok(existsSync(join(ctx.root, "made")));
    assert.equal(ctx.server.connections(), 2, "the interrupted connection was replaced");
    assert.deepEqual(await readdir(downloads), [], "nothing is left on this Mac");
  } finally {
    await ctx.cleanup();
  }
});

test("probe D: after a failed upload, the next commands get their own replies", { timeout: 30_000 }, async () => {
  const ctx = await setup({});
  try {
    await writeFile(join(ctx.root, "keep.txt"), "keep\n");
    const fs = await FtpFileSystem.open({ host: ctx.server.host, port: ctx.server.port, username: "me", password: "ftp-pass", timeouts: TIMEOUTS });
    try {
      const failing = new Readable({
        read() {
          this.push(Buffer.alloc(1024, 1));
          this.destroy(new Error("the local file could not be read"));
        },
      });
      await assert.rejects(fs.writeAtomic("/up.bin", failing), /could not be read/u);
      assert.deepEqual((await fs.list("/")).map((entry) => entry.name), ["keep.txt"], "the listing is the listing, and the partial upload is hidden or gone");
      assert.equal((await fs.stat("/keep.txt"))?.size, 5);
      await fs.mkdirp("/after");
      assert.ok(existsSync(join(ctx.root, "after")));
    } finally {
      fs.close();
    }
  } finally {
    await ctx.cleanup();
  }
});

test("probe F: a NOOP answered twice does not shift later replies", { timeout: 30_000 }, async () => {
  const ctx = await setup({ doubleNoop: true });
  try {
    await writeFile(join(ctx.root, "f.txt"), "f\n");
    await waitFor(async () => ctx.server.commands.includes("NOOP"), "a keepalive was sent");
    await sleep(100);
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["f.txt"]);
    await ctx.service.makeDirectory({ sessionId: ctx.sid, path: "/g" });
    assert.ok(existsSync(join(ctx.root, "g")));
    assert.ok(ctx.server.connections() >= 2, "the connection with an unasked reply was replaced");
  } finally {
    await ctx.cleanup();
  }
  // A NOOP answered with something other than 200 closes the connection.
  const refused = await setup({ noopReply: "500 NOOP not understood" });
  try {
    await waitFor(async () => (await refused.status())?.status === "reconnecting", "a refused NOOP closes the connection");
    assert.match((await refused.status())?.statusDetail ?? "", /answered NOOP with 500/u);
  } finally {
    await refused.cleanup();
  }
});

test("a listing without sizes does not reject good downloads", { timeout: 30_000 }, async () => {
  const ctx = await setup({ mlsdWithoutSize: true });
  try {
    await writeFile(join(ctx.root, "nosize.txt"), "twelve bytes");
    const downloads = join(ctx.scratch, "downloads");
    await mkdir(downloads);
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "download", sources: ["/nosize.txt"], destinationFolder: downloads, conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    assert.equal((await ctx.service.listTransfers())[0]?.state, "done", JSON.stringify(await ctx.service.listTransfers()));
    assert.equal(await readFile(join(downloads, "nosize.txt"), "utf8"), "twelve bytes");
  } finally {
    await ctx.cleanup();
  }
});

test("a leftover aside copy is reported and partial names are hidden from listings", { timeout: 30_000 }, async () => {
  const warnings: string[] = [];
  const ctx = await setup({ refuseDeleMatching: /orvlet-partial-replaced/u }, {}, { logger: { info: () => undefined, warn: (message: string) => warnings.push(message) } });
  try {
    await writeFile(join(ctx.root, "doc.txt"), "old\n");
    const local = join(ctx.scratch, "local");
    await mkdir(local);
    await writeFile(join(local, "doc.txt"), "new\n");
    await ctx.service.enqueueTransfer({ sessionId: ctx.sid, direction: "upload", sources: [join(local, "doc.txt")], destinationFolder: "/", conflict: "overwrite" });
    await ctx.service.waitForTransfers();
    assert.equal((await ctx.service.listTransfers())[0]?.state, "done");
    assert.equal(await readFile(join(ctx.root, "doc.txt"), "utf8"), "new\n");
    const leftover = (await readdir(ctx.root)).find((name) => name.includes("orvlet-partial-replaced"));
    assert.ok(leftover, "the server kept the aside copy");
    assert.ok(warnings.some((message) => message.includes(`/${leftover}`)), `the log names it: ${warnings.join(" | ")}`);
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["doc.txt"], "hidden from the listing");
  } finally {
    await ctx.cleanup();
  }
});

test("Reconnected. clears after a while", { timeout: 30_000 }, async () => {
  const ctx = await setup({}, {}, { ftpReconnectedNoteMs: 200 });
  try {
    ctx.server.dropConnections();
    await waitFor(async () => (await ctx.status())?.status === "reconnecting", "lost");
    await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" });
    assert.equal((await ctx.status())?.statusDetail, "Reconnected.");
    await waitFor(async () => (await ctx.status())?.statusDetail === undefined, "the note clears");
    assert.equal((await ctx.status())?.status, "connected");
  } finally {
    await ctx.cleanup();
  }
});

test("a reply that does not fit its command resets the connection and keeps EPSV on (probe P7b)", { timeout: 30_000 }, async () => {
  const ctx = await setup({ strayBeforeFirstEpsv: "200 stray" });
  try {
    await writeFile(join(ctx.root, "b.txt"), "bee");
    await assert.rejects(ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" }), /answered EPSV with 200, which does not fit it/u);
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" })).map((entry) => entry.name), ["b.txt"]);
    assert.equal(ctx.server.connections(), 2, "the out-of-step connection was replaced");
    assert.equal(ctx.server.commands.filter((line) => line === "EPSV").length, 2, "EPSV is still used on the new connection");
    assert.ok(!ctx.server.commands.includes("PASV"), "EPSV was not turned off by the stray reply");
  } finally {
    await ctx.cleanup();
  }
});

test("any 421 closes the connection", { timeout: 30_000 }, async () => {
  const ctx = await setup({ noopReply: "421 Idle too long" });
  try {
    await waitFor(async () => (await ctx.status())?.status === "reconnecting", "a 421 closes the connection");
    assert.match((await ctx.status())?.statusDetail ?? "", /closing the connection: 421 Idle too long/u);
  } finally {
    await ctx.cleanup();
  }
});

test("a cancelled download never sends RETR, and a copy that stops destroys its source (probes P9, P5)", { timeout: 30_000 }, async () => {
  const ctx = await setup({}, { dataIdleTimeoutMs: 5_000 });
  try {
    await writeFile(join(ctx.root, "big.bin"), Buffer.alloc(4 * 1024 * 1024, 1));
    const fs = await FtpFileSystem.open({ host: ctx.server.host, port: ctx.server.port, username: "me", password: "ftp-pass", timeouts: { ...TIMEOUTS, dataIdleTimeoutMs: 5_000 } });
    try {
      // P9: already cancelled.
      const cancelled = new AbortController();
      cancelled.abort();
      const before = ctx.server.commands.length;
      await assert.rejects(fs.openRead("/big.bin", cancelled.signal), /cancelled/u);
      assert.ok(!ctx.server.commands.slice(before).some((line) => line.startsWith("RETR")), "RETR was never sent");

      // P5: the destination stops before reading (it sees the cancel); the source is destroyed, so
      // the connection is free long before the 5 s data timeout.
      const controller = new AbortController();
      // A destination that never reads and gives up when cancelled (as LocalFileSystem does when
      // it sees an aborted signal before reading).
      const stalled = {
        kind: "local",
        writeAtomic: (_path: string, _source: unknown, options: { signal?: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("stopped before reading")), { once: true })),
      } as unknown as LocalFileSystem;
      const started = Date.now();
      const copying = copyFileBetween(fs, "/big.bin", stalled, join(ctx.scratch, "big.bin"), { signal: controller.signal });
      await waitFor(async () => ctx.server.commands.includes("RETR /big.bin"), "the download started");
      controller.abort();
      await assert.rejects(copying);
      assert.deepEqual((await fs.list("/")).map((entry) => entry.name), ["big.bin"]);
      assert.ok(Date.now() - started < 3_000, `the connection was free again after ${Date.now() - started} ms`);
    } finally {
      fs.close();
    }
  } finally {
    await ctx.cleanup();
  }
});

test("closing during a reconnect keeps no new connection and runs no queued action (probe P6)", { timeout: 30_000 }, async () => {
  const ctx = await setup({ greetingDelayAfterFirstMs: 150 });
  try {
    const fs = await FtpFileSystem.open({ host: ctx.server.host, port: ctx.server.port, username: "me", password: "ftp-pass", timeouts: TIMEOUTS });
    ctx.server.dropConnections();
    await sleep(30);
    const first = fs.list("/");
    const queued = fs.stat("/anything");
    setTimeout(() => fs.close(), 50);
    await assert.rejects(first, /closed/u);
    await assert.rejects(queued, /closed/u);
    await sleep(250);
    // The service's own session is the only connection left.
    await ctx.service.disconnect({ sessionId: ctx.sid });
    await waitFor(async () => ctx.server.openConnections() === 0, "no connection is left open");
  } finally {
    await ctx.cleanup();
  }
});

test("deleting a folder removes Orvlet's hidden entries; a user's name with the marker is shown", { timeout: 30_000 }, async () => {
  const ctx = await setup({});
  try {
    await mkdir(join(ctx.root, "dir"));
    await writeFile(join(ctx.root, "dir", ".a.txt.orvlet-partial-1a2b3c4d"), "partial");
    await writeFile(join(ctx.root, "dir", "notes.orvlet-partial-v2.txt"), "precious");
    await writeFile(join(ctx.root, "dir", "a.txt"), "a");
    assert.deepEqual((await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/dir" })).map((entry) => entry.name), ["a.txt", "notes.orvlet-partial-v2.txt"]);
    await ctx.service.deleteEntry({ sessionId: ctx.sid, path: "/dir" });
    assert.equal(existsSync(join(ctx.root, "dir")), false, "the folder and its hidden entry are gone");
  } finally {
    await ctx.cleanup();
  }
  // A refused delete of a hidden entry names it.
  const refused = await setup({ refuseDeleMatching: /orvlet-partial-/u });
  try {
    await mkdir(join(refused.root, "dir"));
    await writeFile(join(refused.root, "dir", ".a.txt.orvlet-partial-1a2b3c4d"), "partial");
    await assert.rejects(refused.service.deleteEntry({ sessionId: refused.sid, path: "/dir" }), /deleting \/dir\/\.a\.txt\.orvlet-partial-1a2b3c4d failed: 550/u);
  } finally {
    await refused.cleanup();
  }
});

test("one Reconnected. timer per connection: a second reconnect restarts it", { timeout: 30_000 }, async () => {
  const ctx = await setup({}, {}, { ftpReconnectedNoteMs: 400 });
  try {
    const reconnect = async () => {
      ctx.server.dropConnections();
      await waitFor(async () => (await ctx.status())?.status === "reconnecting", "lost");
      await ctx.service.listDirectory({ sessionId: ctx.sid, path: "/" });
    };
    await reconnect();
    const firstAt = Date.now();
    await sleep(250);
    await reconnect();
    const secondAt = Date.now();
    // Past the first timer's deadline, but not the second's: the note is still there.
    await sleep(Math.max(0, firstAt + 450 - Date.now()));
    if (Date.now() < secondAt + 350) assert.equal((await ctx.status())?.statusDetail, "Reconnected.", "the first timer did not clear the second note");
    await waitFor(async () => (await ctx.status())?.statusDetail === undefined, "the note clears");
  } finally {
    await ctx.cleanup();
  }
});
