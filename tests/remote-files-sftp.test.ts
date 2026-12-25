// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/remote-files-sftp.test.ts
// Remote Files against a real unprivileged OpenSSH server (specs/remote-files.md): host key
// prompt, browsing, transfers (conflicts, atomic writes, cancel), sync preview/apply (one-way and
// two-way with conflicts and trash), jobs with a bandwidth limit, publishing, batch rename on the
// server, and local/remote/dynamic port forwards carrying real TCP traffic.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { connect as netConnect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { userInfo } from "node:os";
import test from "node:test";
import { parseSshHostKeyError, type SyncOptions } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent, type TestSshd } from "./support/unprivilegedSshd.ts";

const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port };
}

function roundTrip(port: number, payload: Buffer, socks?: { host: string; port: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    let stage = socks ? 0 : 2;
    let expected = payload.length;
    socket.on("connect", () => {
      if (socks) socket.write(Buffer.from([5, 1, 0]));
      else socket.write(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      if (stage === 0) {
        assert.deepEqual([...chunk.subarray(0, 2)], [5, 0]);
        const host = Buffer.from(socks!.host);
        const request = Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([socks!.port >> 8, socks!.port & 0xff])]);
        socket.write(request);
        stage = 1;
        return;
      }
      if (stage === 1) {
        assert.equal(chunk[1], 0, "SOCKS CONNECT succeeded");
        stage = 2;
        const rest = chunk.subarray(10);
        socket.write(payload);
        if (rest.length === 0) return;
        chunk = rest;
      }
      chunks.push(chunk);
      expected -= chunk.length;
      if (expected <= 0) {
        socket.end();
        resolve(Buffer.concat(chunks));
      }
    });
    socket.on("error", reject);
  });
}

const oneWay = (direction: SyncOptions["direction"], extra: Partial<SyncOptions> = {}): SyncOptions => ({
  direction,
  deleteOrphans: false,
  ignore: [".git", "node_modules"],
  conflictRule: "skip",
  ...extra,
});

test("Remote Files over SFTP", { skip: !enabled, timeout: 180_000 }, async () => {
  const sshd: TestSshd = await startTestSshd();
  const echo = await echoServer();
  const service = new RemoteFilesService({
    storageDir: join(sshd.dir, "orvlet", "remote-files"),
    knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet", "ssh", "known_hosts"), readOnlyFiles: [] }),
  });
  const work = join(sshd.dir, "local");
  await mkdir(work, { recursive: true });
  try {
    await withoutSshAgent(async () => {
      const endpoint = await service.saveEndpoint({ name: "Test server", kind: "sftp", host: "127.0.0.1", port: sshd.port, username: userInfo().username, privateKeyPath: sshd.clientKey, initialPath: sshd.home });
      assert.deepEqual((await service.listEndpoints()).map((item) => item.name), ["Test server"]);
      assert.doesNotMatch(await readFile(join(sshd.dir, "orvlet", "remote-files", "endpoints.json"), "utf8"), /password/iu);

      // Host key: unknown first, then the confirmed fingerprint connects.
      const refused = await service.connect({ endpointId: endpoint.id }).then(
        () => assert.fail("expected a host key prompt"),
        (error: Error) => parseSshHostKeyError(error.message),
      );
      assert.equal(refused?.problem.kind, "unknown");
      assert.equal(refused?.problem.fingerprint, await sshd.fingerprint());
      const session = await service.connect({ endpointId: endpoint.id, confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: refused!.problem.fingerprint }] });
      // sftp-server starts in the account's home folder; the endpoint opens the scratch folder instead.
      assert.equal(session.homePath, sshd.home);
      const sid = session.sessionId;

      // Check Mosh runs its probe over the real SSH connection and explains the direct UDP path.
      const mosh = await service.moshAvailability({ sessionId: sid });
      assert.equal(typeof mosh.serverFound, "boolean", JSON.stringify(mosh));
      assert.match(mosh.explanation, /direct UDP route/u);

      // Browse, make a folder, upload a file and a folder.
      await service.makeDirectory({ sessionId: sid, path: join(sshd.home, "incoming") });
      await writeFile(join(work, "report.txt"), "quarterly numbers\n");
      await mkdir(join(work, "site", "css"), { recursive: true });
      await writeFile(join(work, "site", "index.html"), "<h1>hi</h1>\n");
      await writeFile(join(work, "site", "css", "a.css"), "body{}\n");
      await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(work, "report.txt"), join(work, "site")], destinationFolder: join(sshd.home, "incoming"), conflict: "overwrite" });
      await service.waitForTransfers();
      const transfers = await service.listTransfers();
      assert.deepEqual(transfers.map((item) => item.state), ["done", "done"], JSON.stringify(transfers));
      assert.equal(transfers[1]!.filesTotal, 2);
      assert.equal(await readFile(join(sshd.home, "incoming", "report.txt"), "utf8"), "quarterly numbers\n");
      assert.equal(await readFile(join(sshd.home, "incoming", "site", "css", "a.css"), "utf8"), "body{}\n");
      const listed = await service.listDirectory({ sessionId: sid, path: join(sshd.home, "incoming") });
      assert.deepEqual(listed.map((entry) => `${entry.type}:${entry.name}`), ["directory:site", "file:report.txt"]);
      // The source's modification time is kept.
      assert.equal(Math.round((await stat(join(sshd.home, "incoming", "report.txt"))).mtimeMs / 1000), Math.round((await stat(join(work, "report.txt"))).mtimeMs / 1000));

      // Conflicts: skip keeps the old file, rename adds "(1)".
      await writeFile(join(work, "report.txt"), "second version\n");
      await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(work, "report.txt")], destinationFolder: join(sshd.home, "incoming"), conflict: "skip" });
      await service.waitForTransfers();
      assert.equal(await readFile(join(sshd.home, "incoming", "report.txt"), "utf8"), "quarterly numbers\n");
      await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(work, "report.txt")], destinationFolder: join(sshd.home, "incoming"), conflict: "rename" });
      await service.waitForTransfers();
      assert.equal(await readFile(join(sshd.home, "incoming", "report (1).txt"), "utf8"), "second version\n");

      // Download a folder.
      const downloads = join(work, "downloads");
      await mkdir(downloads);
      await service.enqueueTransfer({ sessionId: sid, direction: "download", sources: [join(sshd.home, "incoming", "site")], destinationFolder: downloads, conflict: "overwrite" });
      await service.waitForTransfers();
      assert.equal(await readFile(join(downloads, "site", "index.html"), "utf8"), "<h1>hi</h1>\n");

      // Cancel a large upload: nothing is left under the real name or as a partial file.
      await writeFile(join(work, "big.bin"), randomBytes(64 * 1024 * 1024));
      const [big] = await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(work, "big.bin")], destinationFolder: join(sshd.home, "incoming"), conflict: "overwrite" });
      for (let attempt = 0; attempt < 200 && (await service.listTransfers()).find((item) => item.id === big!.id)!.bytesDone === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await service.cancelTransfer({ transferId: big!.id });
      await service.waitForTransfers();
      const cancelled = (await service.listTransfers()).find((item) => item.id === big!.id)!;
      assert.equal(cancelled.state, "cancelled", JSON.stringify(cancelled));
      assert.equal(existsSync(join(sshd.home, "incoming", "big.bin")), false);
      assert.deepEqual((await readdir(join(sshd.home, "incoming"))).filter((name) => name.includes("orvlet-partial")), []);

      // Rename and delete on the server.
      await service.renameEntry({ sessionId: sid, from: join(sshd.home, "incoming", "report (1).txt"), to: join(sshd.home, "incoming", "report-v2.txt") });
      await service.deleteEntry({ sessionId: sid, path: join(sshd.home, "incoming", "site") });
      assert.equal(existsSync(join(sshd.home, "incoming", "site")), false);
      assert.equal(existsSync(join(sshd.home, "incoming", "report-v2.txt")), true);

      // Batch rename on the server (with a swap).
      const photos = join(sshd.home, "photos");
      await mkdir(photos);
      for (const name of ["IMG_a.jpg", "IMG_b.jpg", "IMG_c.jpg"]) await writeFile(join(photos, name), name);
      const rule = { find: "^IMG_(\\w)$", replace: "holiday-{n}-$1", regex: true, caseSensitive: true, counterStart: 1, counterPadding: 2, caseConversion: "none" as const, includeExtension: false };
      const preview = await service.previewBatchRename({ sessionId: sid, folder: photos, names: ["IMG_a.jpg", "IMG_b.jpg", "IMG_c.jpg"], rule });
      assert.deepEqual(preview.items.map((item) => item.to), ["holiday-01-a.jpg", "holiday-02-b.jpg", "holiday-03-c.jpg"]);
      assert.equal((await service.applyBatchRename({ sessionId: sid, folder: photos, names: ["IMG_a.jpg", "IMG_b.jpg", "IMG_c.jpg"], rule })).renamed, 3);
      assert.deepEqual((await readdir(photos)).sort(), ["holiday-01-a.jpg", "holiday-02-b.jpg", "holiday-03-c.jpg"]);
      assert.equal(await readFile(join(photos, "holiday-02-b.jpg"), "utf8"), "IMG_b.jpg");

      // Sync: preview writes nothing; apply uploads; changed-since-preview files are skipped.
      const project = join(work, "project");
      const mirror = join(sshd.home, "mirror");
      await mkdir(join(project, "src"), { recursive: true });
      await mkdir(join(project, "node_modules", "dep"), { recursive: true });
      await writeFile(join(project, "src", "a.ts"), "export const a = 1;\n");
      await writeFile(join(project, "src", "b.ts"), "export const b = 2;\n");
      await writeFile(join(project, "node_modules", "dep", "x.js"), "ignored\n");
      await mkdir(mirror);
      const upload = await service.previewSync({ sessionId: sid, localRoot: project, remoteRoot: mirror, options: oneWay("upload") });
      assert.equal(upload.summary.create, 2);
      assert.equal(existsSync(join(mirror, "src")), false, "a preview writes nothing");
      await writeFile(join(project, "src", "b.ts"), "export const b = 3; // edited after the preview\n");
      const uploaded = await service.applySync({ planId: upload.planId });
      assert.equal(uploaded.copied, 1);
      assert.equal(uploaded.skippedChanged, 1);
      assert.equal(existsSync(join(mirror, "node_modules")), false, "ignored folders are not synced");
      await assert.rejects(service.applySync({ planId: upload.planId }), /preview again/u);

      // Update with trash: the overwritten remote file is kept in the sync trash.
      const second = await service.previewSync({ sessionId: sid, localRoot: project, remoteRoot: mirror, options: oneWay("upload", { deleteOrphans: true }) });
      await writeFile(join(mirror, "stale.txt"), "only on the server\n");
      await utimes(join(project, "src", "a.ts"), new Date(), new Date(Date.now() + 60_000));
      const second2 = await service.previewSync({ sessionId: sid, localRoot: project, remoteRoot: mirror, options: oneWay("upload", { deleteOrphans: true }) });
      void second;
      assert.deepEqual(second2.items.filter((item) => item.action !== "skip").map((item) => `${item.action}:${item.path}`).sort(), ["create:src/b.ts", "delete:stale.txt", "update:src/a.ts"]);
      const applied = await service.applySync({ planId: second2.planId });
      assert.equal(applied.copied, 2);
      assert.equal(applied.deleted, 1);
      assert.ok(applied.trash.remote);
      assert.equal(await readFile(join(applied.trash.remote!, "stale.txt"), "utf8"), "only on the server\n");
      assert.equal(await readFile(join(applied.trash.remote!, "src", "a.ts"), "utf8"), "export const a = 1;\n");
      assert.equal(existsSync(join(mirror, "stale.txt")), false);

      // Two-way: first run copies one-sided files; later runs propagate changes and report conflicts.
      const left = join(work, "left");
      const right = join(sshd.home, "right");
      await mkdir(left);
      await mkdir(right);
      await writeFile(join(left, "l.txt"), "left\n");
      await writeFile(join(right, "r.txt"), "right\n");
      const two = oneWay("two-way", { deleteOrphans: true });
      const firstTwoWay = await service.applySync({ planId: (await service.previewSync({ sessionId: sid, localRoot: left, remoteRoot: right, options: two })).planId });
      assert.equal(firstTwoWay.copied, 2);
      assert.equal(await readFile(join(right, "l.txt"), "utf8"), "left\n");
      assert.equal(await readFile(join(left, "r.txt"), "utf8"), "right\n");
      await writeFile(join(right, "l.txt"), "changed on the server\n");
      await writeFile(join(left, "r.txt"), "changed here\n");
      const later = new Date(Date.now() + 120_000);
      await utimes(join(right, "l.txt"), later, later);
      await utimes(join(left, "r.txt"), later, later);
      const propagated = await service.previewSync({ sessionId: sid, localRoot: left, remoteRoot: right, options: two });
      assert.deepEqual(propagated.items.map((item) => `${item.action}:${item.target ?? ""}:${item.path}`), ["update:local:l.txt", "update:remote:r.txt"]);
      await service.applySync({ planId: propagated.planId });
      assert.equal(await readFile(join(left, "l.txt"), "utf8"), "changed on the server\n");
      assert.equal(await readFile(join(right, "r.txt"), "utf8"), "changed here\n");
      // Both sides change the same file: a conflict, left alone with the skip rule.
      await writeFile(join(left, "l.txt"), "edit A\n");
      await writeFile(join(right, "l.txt"), "edit B, longer\n");
      const conflict = await service.previewSync({ sessionId: sid, localRoot: left, remoteRoot: right, options: two });
      assert.deepEqual(conflict.items.find((item) => item.path === "l.txt")?.action, "conflict");
      // A deletion on one side propagates to the other (into its trash).
      await import("node:fs/promises").then(({ rm }) => rm(join(left, "r.txt")));
      const deletion = await service.previewSync({ sessionId: sid, localRoot: left, remoteRoot: right, options: two });
      const deletionRun = await service.applySync({ planId: deletion.planId });
      assert.equal(deletionRun.deleted, 1);
      assert.equal(existsSync(join(right, "r.txt")), false);
      assert.equal(await readFile(join(deletionRun.trash.remote!, "r.txt"), "utf8"), "changed here\n");
      assert.equal(await readFile(join(right, "l.txt"), "utf8"), "edit B, longer\n", "the conflict was not overwritten");

      // A job with a bandwidth limit: 96 KB at 32 KB/s takes about 2 s or more.
      const jobLocal = join(work, "job");
      await mkdir(jobLocal);
      await writeFile(join(jobLocal, "payload.bin"), randomBytes(96 * 1024));
      await mkdir(join(sshd.home, "job-mirror"));
      const job = await service.saveSyncJob({ name: "Nightly", endpointId: endpoint.id, localRoot: jobLocal, remoteRoot: join(sshd.home, "job-mirror"), options: oneWay("upload"), automatic: false, intervalMinutes: 60, bandwidthKBps: 32 });
      const started = Date.now();
      const jobRun = await service.runSyncJob({ jobId: job.id });
      const elapsed = Date.now() - started;
      assert.equal(jobRun.copied, 1);
      assert.ok(elapsed >= 1800, `the bandwidth limit slowed the transfer (${elapsed} ms)`);
      assert.equal((await service.listSyncJobs())[0]!.lastRun?.copied, 1);

      // Publishing: new files, then only changed ones, and a remote change is a conflict.
      const workspaceKey = "/workspace/site";
      const publishRoot = join(sshd.home, "www");
      await service.setPublishingMapping({ workspaceKey, mapping: { workspaceKey, endpointId: endpoint.id, localRoot: project, remoteRoot: publishRoot, ignore: [] } });
      const queue1 = await service.listPublishQueue({ workspaceKey, sessionId: sid });
      assert.deepEqual(queue1.map((item) => `${item.status}:${item.path}`), ["new:src/a.ts", "new:src/b.ts"], "node_modules is ignored by default");
      await service.publish({ workspaceKey, sessionId: sid, paths: queue1.map((item) => item.path) });
      assert.deepEqual(await service.listPublishQueue({ workspaceKey, sessionId: sid }), []);
      await writeFile(join(project, "src", "a.ts"), "export const a = 42;\n");
      await writeFile(join(publishRoot, "src", "b.ts"), "changed on the server\n");
      await writeFile(join(project, "src", "b.ts"), "changed locally too\n");
      const queue2 = await service.listPublishQueue({ workspaceKey, sessionId: sid });
      assert.deepEqual(queue2.map((item) => `${item.status}:${item.path}`), ["changed:src/a.ts", "conflict:src/b.ts"]);
      await service.publish({ workspaceKey, sessionId: sid, paths: ["src/a.ts"] });
      assert.equal(await readFile(join(publishRoot, "src", "a.ts"), "utf8"), "export const a = 42;\n");
      assert.equal(await readFile(join(publishRoot, "src", "b.ts"), "utf8"), "changed on the server\n");

      // Port forwards carrying real traffic.
      const local = await service.startPortForward({ sessionId: sid, kind: "local", bindPort: 0, destinationHost: "127.0.0.1", destinationPort: echo.port });
      const payload = randomBytes(4096);
      assert.deepEqual(await roundTrip(local.bindPort, payload), payload);
      const dynamic = await service.startPortForward({ sessionId: sid, kind: "dynamic", bindPort: 0 });
      assert.deepEqual(await roundTrip(dynamic.bindPort, payload, { host: "127.0.0.1", port: echo.port }), payload);
      const remote = await service.startPortForward({ sessionId: sid, kind: "remote", bindPort: 0, destinationHost: "127.0.0.1", destinationPort: echo.port });
      assert.ok(remote.bindPort > 0);
      assert.deepEqual(await roundTrip(remote.bindPort, payload), payload, "the server-side port reaches this side");
      const views = await service.listPortForwards();
      assert.ok(views.every((view) => view.totalConnections >= 1 && view.bytesIn >= payload.length), JSON.stringify(views));
      await service.stopPortForward({ forwardId: local.id });
      await assert.rejects(roundTrip(local.bindPort, payload));
      assert.match(sshd.log(), /Accepted publickey/u);

      await service.disconnect({ sessionId: sid });
      assert.deepEqual(await service.listPortForwards(), [], "disconnecting stops the endpoint's forwards");
    });
  } finally {
    await service.dispose();
    echo.server.close();
    await sshd.stop();
  }
});
