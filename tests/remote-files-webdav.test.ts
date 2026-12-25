// Run with: ORVLET_TEST_HTTPD=1 pnpm exec tsx --test tests/remote-files-webdav.test.ts
// Remote Files against a real WebDAV server (Apache httpd + mod_dav from macOS, unprivileged on
// 127.0.0.1): Basic authentication, listing, upload, download, folders, move, delete, a sync
// preview/apply, and the https-only rule for public hosts (specs/remote-files.md).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { startTestWebDavServer, webDavServerAvailable } from "./support/testWebDavServer.ts";

const enabled = process.env.ORVLET_TEST_HTTPD === "1" && webDavServerAvailable;

test("Remote Files over WebDAV", { skip: !enabled, timeout: 120_000 }, async () => {
  const server = await startTestWebDavServer({ basicAuth: { user: "dav", password: "s3cret-pass" } });
  const scratch = await mkdtemp(join(process.env.ORVLET_TEST_SSHD_DIR?.trim() || tmpdir(), "webdav-client-"));
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
  try {
    await assert.rejects(service.saveEndpoint({ name: "Public", kind: "webdav", url: "http://example.com/dav/" }), /use https/u);
    const endpoint = await service.saveEndpoint({ name: "NAS", kind: "webdav", url: server.url, username: "dav" });
    await assert.rejects(service.connect({ endpointId: endpoint.id, password: "wrong" }), /HTTP 401/u);
    const session = await service.connect({ endpointId: endpoint.id, password: "s3cret-pass" });
    assert.equal(session.homePath, "/share");
    const sid = session.sessionId;

    const local = join(scratch, "local");
    await mkdir(join(local, "docs", "img"), { recursive: true });
    await writeFile(join(local, "docs", "readme.md"), "# Docs\n");
    await writeFile(join(local, "docs", "img", "logo.svg"), "<svg/>\n");
    await writeFile(join(local, "name with spaces & ü.txt"), "unicode ok\n");
    await service.enqueueTransfer({ sessionId: sid, direction: "upload", sources: [join(local, "docs"), join(local, "name with spaces & ü.txt")], destinationFolder: "/share", conflict: "overwrite" });
    await service.waitForTransfers();
    assert.deepEqual((await service.listTransfers()).map((item) => item.state), ["done", "done"], JSON.stringify(await service.listTransfers()));
    assert.equal(await readFile(join(server.root, "docs", "img", "logo.svg"), "utf8"), "<svg/>\n");
    assert.equal(await readFile(join(server.root, "name with spaces & ü.txt"), "utf8"), "unicode ok\n");
    assert.deepEqual((await readdir(server.root)).filter((name) => name.includes("orvlet-partial")), [], "no partial files remain");

    const listing = await service.listDirectory({ sessionId: sid, path: "/share" });
    assert.deepEqual(listing.map((entry) => `${entry.type}:${entry.name}`), ["directory:docs", "file:name with spaces & ü.txt"]);
    assert.equal(listing[1]!.size, "unicode ok\n".length);

    await service.makeDirectory({ sessionId: sid, path: "/share/archive" });
    await service.renameEntry({ sessionId: sid, from: "/share/docs/readme.md", to: "/share/archive/readme.md" });
    assert.equal(await readFile(join(server.root, "archive", "readme.md"), "utf8"), "# Docs\n");
    await assert.rejects(service.renameEntry({ sessionId: sid, from: "/share/archive/readme.md", to: "/share/docs/img/logo.svg" }), /already exists/u);

    const downloads = join(scratch, "downloads");
    await mkdir(downloads);
    await service.enqueueTransfer({ sessionId: sid, direction: "download", sources: ["/share/archive"], destinationFolder: downloads, conflict: "overwrite" });
    await service.waitForTransfers();
    assert.equal(await readFile(join(downloads, "archive", "readme.md"), "utf8"), "# Docs\n");

    // Sync upload to WebDAV: preview, apply, and a second preview has nothing to copy.
    const site = join(scratch, "site");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<p>v1</p>\n");
    await service.makeDirectory({ sessionId: sid, path: "/share/site" });
    const options = { direction: "upload" as const, deleteOrphans: true, ignore: [], conflictRule: "skip" as const };
    const plan = await service.previewSync({ sessionId: sid, localRoot: site, remoteRoot: "/share/site", options });
    assert.equal((await service.applySync({ planId: plan.planId })).copied, 1);
    assert.equal(await readFile(join(server.root, "site", "index.html"), "utf8"), "<p>v1</p>\n");
    const again = await service.previewSync({ sessionId: sid, localRoot: site, remoteRoot: "/share/site", options });
    assert.equal(again.summary.create + again.summary.update, 0, JSON.stringify(again.items));

    await service.deleteEntry({ sessionId: sid, path: "/share/docs" });
    assert.equal(existsSync(join(server.root, "docs")), false);
    await service.disconnect({ sessionId: sid });
  } finally {
    await service.dispose();
    await server.stop();
    await rm(scratch, { recursive: true, force: true });
  }
});
