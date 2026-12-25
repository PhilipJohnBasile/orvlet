// The Local Host exposes Remote Files over the service RPC (specs/remote-files.md): methods and
// events reach the lazily loaded implementation through ProxyChannel, as the renderer calls them.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyChannel } from "../packages/rpc/src/proxy-channel.ts";
import { createRemoteFilesHost } from "../packages/desktop/src/host/remoteFilesHost.ts";

test("Remote Files through the Host's service channel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-remote-files-host-"));
  const host = createRemoteFilesHost({ dataRoot: dir, logger: { info: () => undefined, warn: () => undefined } });
  try {
    const channel = ProxyChannel.fromService<unknown>(host.service);
    assert.deepEqual(await channel.call(undefined, "listEndpoints"), []);
    const jobsSeen: unknown[] = [];
    const subscription = channel.listen<unknown[]>(undefined, "onDidChangeSyncJobs")((jobs) => jobsSeen.push(jobs));
    await mkdir(join(dir, "a"));
    await mkdir(join(dir, "b"));
    await writeFile(join(dir, "a", "x.txt"), "x");
    const job = (await channel.call(undefined, "saveSyncJob", [
      {
        name: "Local mirror",
        endpointId: null,
        localRoot: join(dir, "a"),
        remoteRoot: join(dir, "b"),
        options: { direction: "upload", deleteOrphans: false, ignore: [], conflictRule: "skip" },
        automatic: false,
        intervalMinutes: 60,
      },
    ])) as { id: string };
    const result = (await channel.call(undefined, "runSyncJob", [{ jobId: job.id }])) as { copied: number };
    assert.equal(result.copied, 1);
    assert.ok(jobsSeen.length >= 1, "the job change event reached the channel listener");
    await assert.rejects(async () => channel.call(undefined, "dispose"), /Method not found/u, "internal methods are not exposed");
    subscription.dispose();
  } finally {
    host.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
