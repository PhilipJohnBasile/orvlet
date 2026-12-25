// Run with: pnpm exec tsx --test tests/remote-files-s3-ftp.test.ts
// Remote Files S3 and FTP endpoints (specs/remote-files.md). The S3 signer against AWS's published
// Signature Version 4 example; the S3 file system through the Remote Files service against an
// in-test S3 server that verifies every signature independently (tests/support/testS3Server.ts);
// the FTP file system against an in-test FTP server written in Node (tests/support/testFtpServer.ts);
// and the private-network rules. No real S3 service or FTP daemon is used.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { EMPTY_PAYLOAD_SHA256, signS3Request } from "../packages/server/src/remote/files/s3SigV4.ts";
import { parseMlsdLine, parsePassivePort, parseUnixListLine } from "../packages/server/src/remote/files/ftpFileSystem.ts";
import { startTestS3Server } from "./support/testS3Server.ts";
import { S3FileSystem } from "../packages/server/src/remote/files/s3FileSystem.ts";
import { isPrivateNetworkHost } from "../packages/shared/src/remoteFiles.ts";
import { Readable } from "node:stream";
import { startTestFtpServer } from "./support/testFtpServer.ts";

test("the S3 signer reproduces AWS's published GetObject example", () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html ("GET Object").
  const signed = signS3Request({
    method: "GET",
    url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
    headers: { range: "bytes=0-9" },
    payloadHash: EMPTY_PAYLOAD_SHA256,
    region: "us-east-1",
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    date: new Date("2013-05-24T00:00:00Z"),
  });
  assert.equal(signed.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  assert.match(signed.headers.authorization!, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/u);
});

test("FTP reply and listing parsers", () => {
  assert.deepEqual(parseMlsdLine("type=file;size=12;modify=20260930120000; a b.txt"), { name: "a b.txt", type: "file", size: 12, sizeKnown: true, mtimeMs: Date.UTC(2026, 8, 30, 12) });
  assert.equal(parseMlsdLine("type=file;modify=20260930120000; nosize.txt")?.sizeKnown, false, "a missing size is unknown, not 0");
  assert.equal(parseMlsdLine("type=cdir; ."), null);
  assert.equal(parseUnixListLine("drwxr-xr-x 2 me staff 64 Sep 30 2025 docs")?.type, "directory");
  assert.equal(parseUnixListLine("-rw-r--r-- 1 me staff 5 Jan 02 2026 x y.txt")?.name, "x y.txt");
  assert.equal(parsePassivePort({ code: 229, text: "Entering Extended Passive Mode (|||50123|)" }), 50123);
  assert.equal(parsePassivePort({ code: 227, text: "Entering Passive Mode (203,0,113,9,195,80)" }), 195 * 256 + 80, "only the port is taken");
});

test("Remote Files over S3: signed requests, browse, transfer, folders, rename, sync and delete", { timeout: 60_000 }, async () => {
  const s3 = await startTestS3Server({ bucket: "team-files", accessKeyId: "AKIDTESTEXAMPLE", secretAccessKey: "test-secret/key+1", pageSize: 1 });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-s3-"));
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
  try {
    await assert.rejects(
      service.saveEndpoint({ name: "Public", kind: "s3", url: "http://s3.example.com", bucket: "team-files", username: "AKID" }),
      /use https/u,
    );
    await assert.rejects(service.saveEndpoint({ name: "No bucket", kind: "s3", url: s3.url, username: "AKID" }), /bucket/u);
    const endpoint = await service.saveEndpoint({ name: "Team", kind: "s3", url: s3.url, bucket: "team-files", region: "eu-central-1", username: "AKIDTESTEXAMPLE" });
    const endpointsFile = await readFile(join(scratch, "remote-files", "endpoints.json"), "utf8");
    assert.doesNotMatch(endpointsFile, /test-secret/u, "the secret is never stored with the endpoint");
    await assert.rejects(service.connect({ endpointId: endpoint.id }), /secret access key.*password/u);
    await assert.rejects(service.connect({ endpointId: endpoint.id, password: "wrong" }), /HTTP 403 SignatureDoesNotMatch/u);
    assert.equal(s3.stats.refused, 1);

    const session = await service.connect({ endpointId: endpoint.id, password: "test-secret/key+1" });
    assert.equal(session.kind, "s3");
    assert.equal(session.homePath, "/");
    const sid = session.sessionId;

    const local = join(scratch, "local");
    await mkdir(join(local, "docs", "img"), { recursive: true });
    await writeFile(join(local, "docs", "readme.md"), "# Docs\n");
    await writeFile(join(local, "docs", "img", "logo.svg"), "<svg/>\n");
    await writeFile(join(local, "name with spaces & ü+.txt"), "unicode ok\n");
    await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(local, "docs"), join(local, "name with spaces & ü+.txt")], destinationFolder: "/", conflict: "overwrite" });
    await service.waitForTransfers();
    assert.deepEqual((await service.listTransfers()).map((item) => item.state), ["done", "done"], JSON.stringify(await service.listTransfers()));
    assert.equal(s3.objects.get("docs/img/logo.svg")?.data.toString(), "<svg/>\n");
    assert.equal(s3.objects.get("name with spaces & ü+.txt")?.data.toString(), "unicode ok\n");
    assert.equal([...s3.objects.keys()].filter((key) => key.includes("orvlet-partial")).length, 0, "no partial objects");
    assert.equal(s3.stats.putsWithoutLength, 0, "every upload carried Content-Length");

    // One key per page: listings follow continuation tokens.
    const root = await service.listDirectory({ sessionId: sid, path: "/" });
    assert.deepEqual(root.map((entry) => `${entry.type}:${entry.name}`), ["directory:docs", "file:name with spaces & ü+.txt"]);
    assert.equal(root[1]!.size, "unicode ok\n".length);
    const docs = await service.listDirectory({ sessionId: sid, path: "/docs" });
    assert.deepEqual(docs.map((entry) => `${entry.type}:${entry.name}`), ["directory:img", "file:readme.md"]);

    await service.makeDirectory({ sessionId: sid, path: "/archive" });
    assert.ok(s3.objects.has("archive/"), "an empty folder is a marker object");
    await service.renameEntry({ sessionId: sid, from: "/docs/readme.md", to: "/archive/readme.md" });
    assert.equal(s3.objects.get("archive/readme.md")?.data.toString(), "# Docs\n");
    assert.equal(s3.objects.has("docs/readme.md"), false);
    await assert.rejects(service.renameEntry({ sessionId: sid, from: "/archive/readme.md", to: "/docs/img/logo.svg" }), /already exists/u);

    const downloads = join(scratch, "downloads");
    await mkdir(downloads);
    await service.enqueueTransfer({ sessionId: sid, direction: "download", sources: ["/archive"], destinationFolder: downloads, conflict: "overwrite" });
    await service.waitForTransfers();
    assert.equal(await readFile(join(downloads, "archive", "readme.md"), "utf8"), "# Docs\n");

    // Sync upload: preview, apply, and a second preview has nothing to copy.
    const site = join(scratch, "site");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<p>v1</p>\n");
    await service.makeDirectory({ sessionId: sid, path: "/site" });
    const options = { direction: "upload" as const, deleteOrphans: true, ignore: [], conflictRule: "skip" as const };
    const plan = await service.previewSync({ sessionId: sid, localRoot: site, remoteRoot: "/site", options });
    assert.equal((await service.applySync({ planId: plan.planId })).copied, 1);
    assert.equal(s3.objects.get("site/index.html")?.data.toString(), "<p>v1</p>\n");
    const again = await service.previewSync({ sessionId: sid, localRoot: site, remoteRoot: "/site", options });
    assert.equal(again.summary.create + again.summary.update, 0, JSON.stringify(again.items));

    await service.deleteEntry({ sessionId: sid, path: "/docs" });
    assert.deepEqual([...s3.objects.keys()].filter((key) => key.startsWith("docs/")), [], "every key under the folder is deleted");

    // A background job of an S3 endpoint does not run without a connection (the secret is not stored).
    await service.disconnect({ sessionId: sid });
    const job = await service.saveSyncJob({ name: "S3 backup", endpointId: endpoint.id, localRoot: site, remoteRoot: "/site", options, automatic: true, intervalMinutes: 5 });
    await service.runDueJobs();
    const status = (await service.listSyncJobs()).find((item) => item.id === job.id);
    assert.match(JSON.stringify(status), /needs a password/u);
    assert.ok(s3.stats.verified > 20, `every request was signed (${s3.stats.verified})`);
    assert.equal(s3.stats.refused, 1, "only the wrong secret was refused");
  } finally {
    await service.dispose();
    await s3.stop();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("Remote Files over FTP: login, passive mode, browse, transfer, folders, rename and delete", { timeout: 60_000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-ftp-"));
  const root = join(scratch, "server");
  await mkdir(root);
  // No EPSV, and PASV names another address: data must still go to the control host.
  const ftp = await startTestFtpServer({ root, user: "me", password: "ftp-pass", anonymous: true, noEpsv: true, pasvAddress: "10.9.9.9" });
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
  try {
    await assert.rejects(service.saveEndpoint({ name: "Public", kind: "ftp", host: "203.0.113.7" }), /clear text/u);
    const endpoint = await service.saveEndpoint({ name: "NAS", kind: "ftp", host: ftp.host, port: ftp.port, username: "me" });
    await assert.rejects(service.connect({ endpointId: endpoint.id, password: "wrong" }), /check the user name and password/u);
    const session = await service.connect({ endpointId: endpoint.id, password: "ftp-pass" });
    assert.equal(session.kind, "ftp");
    assert.equal(session.homePath, "/");
    const sid = session.sessionId;

    const local = join(scratch, "local");
    await mkdir(join(local, "docs", "img"), { recursive: true });
    await writeFile(join(local, "docs", "readme.md"), "# Docs\n");
    await writeFile(join(local, "docs", "img", "logo.svg"), "<svg/>\n");
    await writeFile(join(local, "name with spaces.txt"), "spaces ok\n");
    await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(local, "docs"), join(local, "name with spaces.txt")], destinationFolder: "/", conflict: "overwrite" });
    await service.waitForTransfers();
    assert.deepEqual((await service.listTransfers()).map((item) => item.state), ["done", "done"], JSON.stringify(await service.listTransfers()));
    assert.equal(await readFile(join(root, "docs", "img", "logo.svg"), "utf8"), "<svg/>\n");
    assert.equal(await readFile(join(root, "name with spaces.txt"), "utf8"), "spaces ok\n");
    assert.deepEqual((await readdir(root)).filter((name) => name.includes("orvlet-partial")), [], "no partial files remain");
    assert.ok(ftp.commands.some((line) => line.startsWith("STOR /docs/.readme.md.orvlet-partial-")), "uploads go to a partial name first");

    const listing = await service.listDirectory({ sessionId: sid, path: "/" });
    assert.deepEqual(listing.map((entry) => `${entry.type}:${entry.name}`), ["directory:docs", "file:name with spaces.txt"]);

    // Overwrite an existing file (the server refuses RNTO over a file, so the client replaces it).
    await writeFile(join(local, "name with spaces.txt"), "spaces v2\n");
    await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(local, "name with spaces.txt")], destinationFolder: "/", conflict: "overwrite" });
    await service.waitForTransfers();
    assert.equal(await readFile(join(root, "name with spaces.txt"), "utf8"), "spaces v2\n");

    await service.makeDirectory({ sessionId: sid, path: "/archive" });
    await service.renameEntry({ sessionId: sid, from: "/docs/readme.md", to: "/archive/readme.md" });
    assert.equal(await readFile(join(root, "archive", "readme.md"), "utf8"), "# Docs\n");
    await assert.rejects(service.renameEntry({ sessionId: sid, from: "/archive/readme.md", to: "/docs/img/logo.svg" }), /already exists/u);

    const downloads = join(scratch, "downloads");
    await mkdir(downloads);
    await service.enqueueTransfer({ sessionId: sid, direction: "download", sources: ["/archive", "/name with spaces.txt"], destinationFolder: downloads, conflict: "overwrite" });
    await service.waitForTransfers();
    assert.equal(await readFile(join(downloads, "archive", "readme.md"), "utf8"), "# Docs\n");
    assert.equal(await readFile(join(downloads, "name with spaces.txt"), "utf8"), "spaces v2\n");

    await service.deleteEntry({ sessionId: sid, path: "/docs" });
    assert.equal(existsSync(join(root, "docs")), false);
    assert.ok(!ftp.commands.includes("EPSV") || ftp.commands.filter((line) => line === "EPSV").length === 1, "EPSV is not retried after the server refuses it");
    assert.ok(ftp.commands.includes("PASV"));
    await service.disconnect({ sessionId: sid });

    // Anonymous login without a user name.
    const anonymous = await service.saveEndpoint({ name: "Anon", kind: "ftp", host: ftp.host, port: ftp.port });
    const anonSession = await service.connect({ endpointId: anonymous.id });
    assert.deepEqual((await service.listDirectory({ sessionId: anonSession.sessionId, path: "/" })).map((entry) => entry.name), ["archive", "name with spaces.txt"]);
    await service.disconnect({ sessionId: anonSession.sessionId });
    assert.ok(ftp.commands.includes("USER anonymous"));
    assert.ok(!ftp.commands.some((line) => line.includes("ftp-pass")), "the password is not echoed into the server log");
  } finally {
    await service.dispose();
    await ftp.stop();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("S3 listings refuse a repeated continuation token", { timeout: 30_000 }, async () => {
  const s3 = await startTestS3Server({ bucket: "b1", accessKeyId: "AK", secretAccessKey: "sk", pageSize: 1, repeatToken: true });
  try {
    s3.objects.set("a.txt", { data: Buffer.from("a"), mtime: new Date() });
    s3.objects.set("b.txt", { data: Buffer.from("b"), mtime: new Date() });
    s3.objects.set("c.txt", { data: Buffer.from("c"), mtime: new Date() });
    const fs = new S3FileSystem({ url: s3.url, bucket: "b1", credentials: { accessKeyId: "AK", secretAccessKey: "sk" } });
    await assert.rejects(fs.list("/"), /repeated a continuation token/u);
    assert.ok(s3.stats.verified <= 3, "it stopped instead of looping");
  } finally {
    await s3.stop();
  }
});

test("S3 sync preview rejects truncated pages without a usable continuation token", { timeout: 60_000 }, async () => {
  const malformedResponses = [
    ["missing", { omitNextContinuationToken: true }],
    ["whitespace-only", { whitespaceNextContinuationToken: true }],
  ] as const;
  for (const [label, response] of malformedResponses) {
    const s3 = await startTestS3Server({ bucket: "bucket", accessKeyId: "AK", secretAccessKey: "sk", pageSize: 1, ...response });
    const scratch = await mkdtemp(join(tmpdir(), "orvlet-s3-truncated-"));
    const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
    try {
      const endpoint = await service.saveEndpoint({ name: "S3", kind: "s3", url: s3.url, bucket: "bucket", username: "AK" });
      const session = await service.connect({ endpointId: endpoint.id, password: "sk" });
      assert.deepEqual(await service.listDirectory({ sessionId: session.sessionId, path: "/" }), [], "a non-truncated empty page is valid");

      // The next listing has multiple keys and therefore requires a continuation token.
      const mtime = new Date("2026-09-30T12:00:00.000Z");
      s3.objects.set("a.txt", { data: Buffer.from("a"), mtime });
      s3.objects.set("b.txt", { data: Buffer.from("b"), mtime });
      const localRoot = join(scratch, "local");
      await mkdir(localRoot);
      await writeFile(join(localRoot, "a.txt"), "a");
      await assert.rejects(
        service.previewSync({
          sessionId: session.sessionId,
          localRoot,
          remoteRoot: "/",
          options: { direction: "two-way", deleteOrphans: true, ignore: [], conflictRule: "skip" },
        }),
        /S3 listing is truncated but has no nonempty continuation token/u,
        `${label} continuation token must not produce a sync plan`,
      );
    } finally {
      await service.dispose();
      await s3.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test("S3 uploads over the object limit are refused before or while spooling", { timeout: 30_000 }, async () => {
  const s3 = await startTestS3Server({ bucket: "b1", accessKeyId: "AK", secretAccessKey: "sk" });
  const spoolRoot = await mkdtemp(join(tmpdir(), "orvlet-s3-spool-"));
  const priorTmp = process.env.TMPDIR;
  process.env.TMPDIR = spoolRoot;
  try {
    const fs = new S3FileSystem({ url: s3.url, bucket: "b1", credentials: { accessKeyId: "AK", secretAccessKey: "sk" }, maxObjectBytes: 1024 });
    let read = 0;
    const counting = () =>
      Readable.from(
        (function* () {
          for (let i = 0; i < 64; i += 1) {
            read += 256;
            yield Buffer.alloc(256, 1);
          }
        })(),
      );
    await assert.rejects(fs.writeAtomic("/declared.bin", counting(), { sizeBytes: 2048 }), /larger than 1024 bytes/u);
    assert.equal(read, 0, "a declared size over the limit is refused before reading");
    await assert.rejects(fs.writeAtomic("/streamed.bin", counting()), /larger than 1024 bytes/u);
    assert.ok(read < 64 * 256, `spooling stopped at the limit (${read} bytes read)`);
    assert.deepEqual(await readdir(spoolRoot), [], "the spool is removed");
    assert.equal(s3.objects.size, 0, "nothing was uploaded");
    await fs.writeAtomic("/small.bin", Readable.from([Buffer.alloc(1024, 2)]), { sizeBytes: 1024 });
    assert.equal(s3.objects.get("small.bin")?.data.length, 1024);
  } finally {
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
    await s3.stop();
    await rm(spoolRoot, { recursive: true, force: true });
  }
});

test("private network addresses: IPv6 prefixes only for literal addresses", () => {
  for (const host of ["127.0.0.1", "10.1.2.3", "192.168.1.20", "::1", "[fd12:3456::1]", "fc00::1", "fe80::1", "nas.local", "localhost"]) {
    assert.equal(isPrivateNetworkHost(host), true, host);
  }
  for (const host of ["fd.example.com", "fcdn.example", "fe80.example.com", "fd::1", "fc::1", "fe8::1", "203.0.113.7", "10.0.0.1.example.com", "10..1.1", "2001:db8::1", "example.com"]) {
    assert.equal(isPrivateNetworkHost(host), false, host);
  }
});
