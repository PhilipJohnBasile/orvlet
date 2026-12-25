// Transfer manager retry (row 1049): a failed transfer is re-queued under the same id, resumes
// after the files that already finished, and a "rename" policy never creates duplicate copies.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { startTestS3Server } from "./support/testS3Server.ts";

test("retryTransfer resumes a failed folder download without repeating finished files", { timeout: 60_000 }, async () => {
  const s3 = await startTestS3Server({ bucket: "team-files", accessKeyId: "AKIDTESTEXAMPLE", secretAccessKey: "test-secret/key+1" });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-retry-"));
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
  try {
    const endpoint = await service.saveEndpoint({ name: "Team", kind: "s3", url: s3.url, bucket: "team-files", region: "us-east-1", username: "AKIDTESTEXAMPLE" });
    const { sessionId } = await service.connect({ endpointId: endpoint.id, password: "test-secret/key+1" });
    const local = join(scratch, "local", "tree");
    await mkdir(local, { recursive: true });
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(local, name), `${name}\n`);
    await service.enqueueTransfer({ sessionId, direction: "upload", sources: [local], destinationFolder: "/", conflict: "overwrite" });
    await service.waitForTransfers();
    await service.clearFinishedTransfers();

    // b.txt cannot be written (a symbolic link is refused), so the download fails after a.txt.
    const downloads = join(scratch, "downloads");
    await mkdir(join(downloads, "tree"), { recursive: true });
    await symlink(join(scratch, "elsewhere.txt"), join(downloads, "tree", "b.txt"));
    const [queued] = await service.enqueueTransfer({ sessionId, direction: "download", sources: ["/tree"], destinationFolder: downloads, conflict: "rename" });
    await service.waitForTransfers();
    const failed = (await service.listTransfers()).find((item) => item.id === queued!.id)!;
    assert.equal(failed.state, "failed", JSON.stringify(failed));
    assert.equal(failed.filesDone, 1);
    const firstCopy = await stat(join(downloads, "tree", "a.txt"));

    await assert.rejects(service.retryTransfer({ transferId: "missing" }), /no longer in the list/u);
    await unlink(join(downloads, "tree", "b.txt"));
    const retried = await service.retryTransfer({ transferId: queued!.id });
    assert.equal(retried.id, queued!.id);
    assert.equal(retried.state, "queued");
    assert.equal(retried.error, undefined);
    assert.equal(retried.bytesDone, "a.txt\n".length, "the finished file stays counted");
    await service.waitForTransfers();
    const done = (await service.listTransfers()).find((item) => item.id === queued!.id)!;
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.filesDone, 3);
    assert.equal(done.bytesDone, done.bytesTotal);
    assert.deepEqual((await readdir(join(downloads, "tree"))).sort(), ["a.txt", "b.txt", "c.txt"], "rename policy made no duplicates");
    assert.equal((await stat(join(downloads, "tree", "a.txt"))).ino, firstCopy.ino, "a.txt was not copied again");
    assert.equal(await readFile(join(downloads, "tree", "c.txt"), "utf8"), "c.txt\n");

    await assert.rejects(service.retryTransfer({ transferId: queued!.id }), /Only a failed or cancelled/u);
    await service.disconnect({ sessionId });
  } finally {
    await service.dispose();
    await s3.stop();
    await rm(scratch, { recursive: true, force: true });
  }
});
