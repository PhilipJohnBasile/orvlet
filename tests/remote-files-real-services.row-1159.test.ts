// Opt-in acceptance against independently started S3-compatible and FTP services.
// Never set these variables to a production endpoint: the tests create and remove one uniquely
// named directory in the selected bucket/server account.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";

const s3 = {
  url: process.env.ORVLET_TEST_REAL_S3_URL?.trim(),
  bucket: process.env.ORVLET_TEST_REAL_S3_BUCKET?.trim(),
  accessKeyId: process.env.ORVLET_TEST_REAL_S3_ACCESS_KEY_ID?.trim(),
  secretAccessKey: process.env.ORVLET_TEST_REAL_S3_SECRET_ACCESS_KEY,
  region: process.env.ORVLET_TEST_REAL_S3_REGION?.trim() || "us-east-1",
};

const ftp = {
  host: process.env.ORVLET_TEST_REAL_FTP_HOST?.trim(),
  port: Number(process.env.ORVLET_TEST_REAL_FTP_PORT || 21),
  username: process.env.ORVLET_TEST_REAL_FTP_USERNAME?.trim(),
  password: process.env.ORVLET_TEST_REAL_FTP_PASSWORD,
};

async function runRemoteFilesWorkflow(options: {
  label: string;
  endpoint: Parameters<RemoteFilesService["saveEndpoint"]>[0];
  password?: string;
}): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-remote-files-live-"));
  const service = new RemoteFilesService({ storageDir: join(scratch, "remote-files") });
  const remoteRoot = `/orvlet-row-1159-${randomUUID()}`;
  let sessionId: string | undefined;
  let remoteRootCreated = false;

  try {
    const endpoint = await service.saveEndpoint(options.endpoint);
    const session = await service.connect({
      endpointId: endpoint.id,
      ...(options.password === undefined ? {} : { password: options.password }),
    });
    sessionId = session.sessionId;

    await service.makeDirectory({ sessionId, path: remoteRoot });
    remoteRootCreated = true;

    const sourceTree = join(scratch, "upload", "tree");
    await mkdir(sourceTree, { recursive: true });
    await writeFile(join(sourceTree, "index.txt"), `${options.label} upload\n`);
    await service.enqueueTransfer({
      sessionId,
      direction: "upload",
      sources: [sourceTree],
      destinationFolder: remoteRoot,
      conflict: "overwrite",
    });
    await service.waitForTransfers();
    assert.deepEqual(
      (await service.listTransfers()).map(({ state }) => state),
      ["done"],
    );

    const browsed = await service.listDirectory({ sessionId, path: remoteRoot });
    assert.deepEqual(
      browsed.map(({ type, name }) => `${type}:${name}`),
      ["directory:tree"],
    );

    const downloadFolder = join(scratch, "download");
    await mkdir(downloadFolder);
    await service.enqueueTransfer({
      sessionId,
      direction: "download",
      sources: [`${remoteRoot}/tree`],
      destinationFolder: downloadFolder,
      conflict: "overwrite",
    });
    await service.waitForTransfers();
    assert.deepEqual(
      (await service.listTransfers()).map(({ state }) => state),
      ["done", "done"],
    );
    assert.equal(
      await readFile(join(downloadFolder, "tree", "index.txt"), "utf8"),
      `${options.label} upload\n`,
    );

    const localSyncRoot = join(scratch, "sync-source");
    await mkdir(localSyncRoot);
    await writeFile(join(localSyncRoot, "synced.txt"), `${options.label} sync\n`);
    const remoteSyncRoot = `${remoteRoot}/sync`;
    await service.makeDirectory({ sessionId, path: remoteSyncRoot });
    const plan = await service.previewSync({
      sessionId,
      localRoot: localSyncRoot,
      remoteRoot: remoteSyncRoot,
      options: { direction: "upload", deleteOrphans: false, ignore: [], conflictRule: "skip" },
    });
    const result = await service.applySync({ planId: plan.planId });
    assert.equal(result.copied, 1, JSON.stringify(result));
    assert.deepEqual(
      (await service.listDirectory({ sessionId, path: remoteSyncRoot })).map(
        ({ type, name }) => `${type}:${name}`,
      ),
      ["file:synced.txt"],
    );
  } finally {
    if (sessionId && remoteRootCreated) await service.deleteEntry({ sessionId, path: remoteRoot });
    if (sessionId) await service.disconnect({ sessionId });
    await service.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

const hasS3Config = Boolean(s3.url && s3.bucket && s3.accessKeyId && s3.secretAccessKey);
test(
  "Remote Files browse, upload, download and sync against an independently running S3-compatible service",
  {
    skip: hasS3Config
      ? false
      : "set ORVLET_TEST_REAL_S3_URL, ORVLET_TEST_REAL_S3_BUCKET, ORVLET_TEST_REAL_S3_ACCESS_KEY_ID and ORVLET_TEST_REAL_S3_SECRET_ACCESS_KEY for a disposable test bucket",
    timeout: 120_000,
  },
  async () => {
    await runRemoteFilesWorkflow({
      label: "S3",
      endpoint: {
        name: "Remote Files live S3 acceptance",
        kind: "s3",
        url: s3.url!,
        bucket: s3.bucket!,
        username: s3.accessKeyId!,
        region: s3.region,
      },
      password: s3.secretAccessKey!,
    });
  },
);

test(
  "Remote Files browse, upload, download and sync against an independently running FTP daemon",
  {
    skip: ftp.host ? false : "set ORVLET_TEST_REAL_FTP_HOST for a private-network FTP test account",
    timeout: 120_000,
  },
  async () => {
    assert.ok(
      Number.isInteger(ftp.port) && ftp.port > 0 && ftp.port <= 65535,
      "FTP port must be an integer from 1 to 65535",
    );
    await runRemoteFilesWorkflow({
      label: "FTP",
      endpoint: {
        name: "Remote Files live FTP acceptance",
        kind: "ftp",
        host: ftp.host!,
        port: ftp.port,
        ...(ftp.username ? { username: ftp.username } : {}),
      },
      ...(ftp.password === undefined ? {} : { password: ftp.password }),
    });
  },
);
