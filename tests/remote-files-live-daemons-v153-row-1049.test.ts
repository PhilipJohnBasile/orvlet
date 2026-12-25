// Independent local-daemon acceptance for Remote Files. Run with already-installed MinIO and
// vsftpd binaries; no test downloads software or contacts hosted services.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createServer, createConnection } from "node:net";
import test from "node:test";
import {
  signS3Request,
  EMPTY_PAYLOAD_SHA256,
} from "../packages/server/src/remote/files/s3SigV4.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";

const strictAcceptance = process.env.ORVLET_REQUIRE_REMOTE_FILES_DAEMONS === "1";

function findExecutable(name: string, overrideName: string): string | undefined {
  const override = process.env[overrideName]?.trim();
  const candidates = override
    ? [resolve(override)]
    : (process.env.PATH ?? "").split(delimiter).map((path) => join(path, name));
  return candidates.find((candidate) => {
    if (!existsSync(candidate)) return false;
    try {
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const minioExecutable = findExecutable("minio", "ORVLET_TEST_MINIO_PATH");
const vsftpdExecutable = findExecutable("vsftpd", "ORVLET_TEST_VSFTPD_PATH");

function skipForMissingDaemon(executable: string | undefined, name: string): string | false {
  if (executable || strictAcceptance) return false;
  return `${name} is not installed; use strict acceptance mode on a host that already has it`;
}

async function freeLoopbackPort(excluded: number[] = []): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = createServer();
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolveClose, reject) =>
      server.close((error) => (error ? reject(error) : resolveClose())),
    );
    if (!excluded.includes(port)) return port;
  }
  throw new Error("Could not reserve a distinct loopback port for the local daemon test.");
}

function spawnDaemon(executable: string, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  return spawn(executable, args, {
    env: env ? { ...process.env, ...env } : process.env,
    stdio: "ignore",
  });
}

function trackSpawnError(child: ChildProcess): () => Error | null {
  let spawnError: Error | null = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  return () => spawnError;
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolveExit();
    });
    child.kill("SIGTERM");
  });
}

async function waitForHttp(
  url: string,
  child: ChildProcess,
  label: string,
  spawnError: () => Error | null,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastError = "no response";
  while (Date.now() < deadline) {
    if (spawnError()) throw new Error(`${label} could not be started.`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `${label} exited before becoming ready (code ${child.exitCode ?? "signal"}).`,
      );
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(750) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`${label} did not become ready: ${lastError}.`);
}

async function waitForTcp(
  port: number,
  child: ChildProcess,
  label: string,
  spawnError: () => Error | null,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = "connection refused";
  while (Date.now() < deadline) {
    if (spawnError()) throw new Error(`${label} could not be started.`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `${label} exited before becoming ready (code ${child.exitCode ?? "signal"}).`,
      );
    }
    try {
      const socket = await new Promise<ReturnType<typeof createConnection>>(
        (resolveSocket, reject) => {
          const created = createConnection({ host: "127.0.0.1", port });
          created.once("connect", () => resolveSocket(created));
          created.once("error", reject);
          created.setTimeout(500, () => created.destroy(new Error("readiness probe timed out")));
        },
      );
      socket.destroy();
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`${label} did not listen on loopback: ${lastError}.`);
}

async function startMinio(executable: string) {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-row1049-minio-"));
  let child: ChildProcess | undefined;
  try {
    const data = join(scratch, "data");
    await mkdir(data);
    const port = await freeLoopbackPort();
    const consolePort = await freeLoopbackPort([port]);
    const accessKeyId = randomBytes(10).toString("hex");
    const secretAccessKey = randomBytes(32).toString("hex");
    child = spawnDaemon(
      executable,
      [
        "server",
        data,
        "--address",
        `127.0.0.1:${port}`,
        "--console-address",
        `127.0.0.1:${consolePort}`,
      ],
      {
        MINIO_ROOT_USER: accessKeyId,
        MINIO_ROOT_PASSWORD: secretAccessKey,
      },
    );
    await waitForHttp(
      `http://127.0.0.1:${port}/minio/health/ready`,
      child,
      "MinIO",
      trackSpawnError(child),
    );
    return { scratch, child, port, accessKeyId, secretAccessKey };
  } catch (error) {
    if (child) await stopDaemon(child);
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

async function createMinioBucket(
  port: number,
  bucket: string,
  credentials: { accessKeyId: string; secretAccessKey: string },
): Promise<void> {
  const url = new URL(`http://127.0.0.1:${port}/${bucket}`);
  const signed = signS3Request({
    method: "PUT",
    url,
    headers: { "content-length": "0" },
    payloadHash: EMPTY_PAYLOAD_SHA256,
    region: "us-east-1",
    credentials,
  });
  const response = await fetch(url, {
    method: "PUT",
    headers: signed.headers,
    body: Buffer.alloc(0),
  });
  assert.equal(response.status, 200, `MinIO CreateBucket returned HTTP ${response.status}`);
}

async function startVsftpd(executable: string) {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-row1049-vsftpd-"));
  let child: ChildProcess | undefined;
  try {
    const root = join(scratch, "ftp-root");
    const writable = join(root, "incoming");
    const secureChroot = join(scratch, "secure-chroot");
    await mkdir(writable, { recursive: true });
    await mkdir(secureChroot);
    await chmod(root, 0o755);
    await chmod(writable, 0o777);
    await chmod(secureChroot, 0o555);
    const port = await freeLoopbackPort();
    const passivePort = await freeLoopbackPort([port]);
    const account = userInfo().username;
    assert.match(
      account,
      /^[A-Za-z0-9._-]+$/u,
      "the current account name must be safe in the temporary vsftpd config",
    );
    const config = join(scratch, "vsftpd.conf");
    await writeFile(
      config,
      [
        "listen=YES",
        "listen_ipv6=NO",
        "background=NO",
        "listen_address=127.0.0.1",
        `listen_port=${port}`,
        "anonymous_enable=YES",
        "no_anon_password=YES",
        "local_enable=NO",
        "write_enable=YES",
        `ftp_username=${account}`,
        `nopriv_user=${account}`,
        `anon_root=${root}`,
        "anon_world_readable_only=NO",
        "anon_upload_enable=YES",
        "anon_mkdir_write_enable=YES",
        "anon_other_write_enable=YES",
        "anon_umask=022",
        "file_open_mode=0666",
        "pasv_enable=YES",
        "pasv_address=127.0.0.1",
        `pasv_min_port=${passivePort}`,
        `pasv_max_port=${passivePort}`,
        "connect_from_port_20=NO",
        "xferlog_enable=NO",
        "dirmessage_enable=NO",
        `secure_chroot_dir=${secureChroot}`,
        "log_ftp_protocol=NO",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    child = spawnDaemon(executable, [config]);
    await waitForTcp(port, child, "vsftpd", trackSpawnError(child));
    return { scratch, child, port };
  } catch (error) {
    if (child) await stopDaemon(child);
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

async function uploadAndWait(
  service: RemoteFilesService,
  sessionId: string,
  localPath: string,
  destinationFolder: string,
  conflict: "skip" | "overwrite" = "skip",
): Promise<void> {
  await service.enqueueTransfer({
    sessionId,
    direction: "upload",
    sources: [localPath],
    destinationFolder,
    conflict,
  });
  await service.waitForTransfers();
  const latest = (await service.listTransfers()).at(-1);
  assert.equal(latest?.state, "done", JSON.stringify(latest));
}

async function downloadAndWait(
  service: RemoteFilesService,
  sessionId: string,
  remotePath: string,
  destinationFolder: string,
): Promise<void> {
  await service.enqueueTransfer({
    sessionId,
    direction: "download",
    sources: [remotePath],
    destinationFolder,
    conflict: "overwrite",
  });
  await service.waitForTransfers();
  const latest = (await service.listTransfers()).at(-1);
  assert.equal(latest?.state, "done", JSON.stringify(latest));
}

test(
  "Remote Files completes a transfer workflow against a real local MinIO daemon",
  {
    timeout: 90_000,
    skip: skipForMissingDaemon(minioExecutable, "MinIO"),
  },
  async () => {
    assert.ok(minioExecutable, "strict acceptance requires an already-installed MinIO binary");
    const minio = await startMinio(minioExecutable);
    let service: RemoteFilesService | undefined;
    try {
      service = new RemoteFilesService({ storageDir: join(minio.scratch, "orvlet-state") });
      const bucket = `orvlet-row1049-${randomBytes(6).toString("hex")}`;
      await createMinioBucket(minio.port, bucket, minio);
      const endpoint = await service.saveEndpoint({
        name: "Local MinIO acceptance",
        kind: "s3",
        url: `http://127.0.0.1:${minio.port}`,
        region: "us-east-1",
        bucket,
        username: minio.accessKeyId,
      });
      const session = await service.connect({
        endpointId: endpoint.id,
        password: minio.secretAccessKey,
      });
      const storedEndpoints = await readFile(
        join(minio.scratch, "orvlet-state", "endpoints.json"),
        "utf8",
      );
      assert.equal(storedEndpoints.includes(minio.secretAccessKey), false);
      assert.deepEqual(
        await service.listDirectory({ sessionId: session.sessionId, path: "/" }),
        [],
      );
      await service.makeDirectory({ sessionId: session.sessionId, path: "/acceptance" });

      const source = join(minio.scratch, "source.bin");
      const contents = Buffer.from([0, 3, 127, 128, 254, 255, 65, 10]);
      await writeFile(source, contents);
      await uploadAndWait(service, session.sessionId, source, "/acceptance");
      assert.deepEqual(
        (await service.listDirectory({ sessionId: session.sessionId, path: "/acceptance" })).map(
          (entry) => entry.name,
        ),
        ["source.bin"],
      );
      await service.renameEntry({
        sessionId: session.sessionId,
        from: "/acceptance/source.bin",
        to: "/acceptance/renamed.bin",
      });

      const downloads = join(minio.scratch, "downloads");
      await mkdir(downloads);
      await downloadAndWait(service, session.sessionId, "/acceptance/renamed.bin", downloads);
      assert.deepEqual(await readFile(join(downloads, "renamed.bin")), contents);
      await service.deleteEntry({ sessionId: session.sessionId, path: "/acceptance" });
      assert.deepEqual(
        await service.listDirectory({ sessionId: session.sessionId, path: "/" }),
        [],
      );
      await service.disconnect({ sessionId: session.sessionId });
    } finally {
      try {
        await service?.dispose();
      } finally {
        try {
          await stopDaemon(minio.child);
        } finally {
          await rm(minio.scratch, { recursive: true, force: true });
        }
      }
    }
  },
);

test(
  "Remote Files completes a transfer workflow against a real local vsftpd daemon",
  {
    timeout: 90_000,
    skip: skipForMissingDaemon(vsftpdExecutable, "vsftpd"),
  },
  async () => {
    assert.ok(vsftpdExecutable, "strict acceptance requires an already-installed vsftpd binary");
    const ftp = await startVsftpd(vsftpdExecutable);
    let service: RemoteFilesService | undefined;
    try {
      service = new RemoteFilesService({ storageDir: join(ftp.scratch, "orvlet-state") });
      const endpoint = await service.saveEndpoint({
        name: "Local vsftpd acceptance",
        kind: "ftp",
        host: "127.0.0.1",
        port: ftp.port,
      });
      const session = await service.connect({ endpointId: endpoint.id });
      assert.deepEqual(
        (await service.listDirectory({ sessionId: session.sessionId, path: "/" })).map(
          (entry) => entry.name,
        ),
        ["incoming"],
      );
      await service.makeDirectory({ sessionId: session.sessionId, path: "/incoming/acceptance" });

      const source = join(ftp.scratch, "source.bin");
      const contents = Buffer.from([0, 3, 127, 128, 254, 255, 65, 10]);
      await writeFile(source, contents);
      await uploadAndWait(service, session.sessionId, source, "/incoming/acceptance");

      // Exercise the overwrite path against this daemon, then verify the replacement bytes.
      const replacement = Buffer.from("replaced through the real FTP server\n");
      await writeFile(source, replacement);
      await uploadAndWait(service, session.sessionId, source, "/incoming/acceptance", "overwrite");
      assert.deepEqual(
        (
          await service.listDirectory({
            sessionId: session.sessionId,
            path: "/incoming/acceptance",
          })
        ).map((entry) => entry.name),
        ["source.bin"],
      );
      await service.renameEntry({
        sessionId: session.sessionId,
        from: "/incoming/acceptance/source.bin",
        to: "/incoming/acceptance/renamed.bin",
      });

      const downloads = join(ftp.scratch, "downloads");
      await mkdir(downloads);
      await downloadAndWait(
        service,
        session.sessionId,
        "/incoming/acceptance/renamed.bin",
        downloads,
      );
      assert.deepEqual(await readFile(join(downloads, "renamed.bin")), replacement);
      await service.deleteEntry({ sessionId: session.sessionId, path: "/incoming/acceptance" });
      assert.deepEqual(
        (await service.listDirectory({ sessionId: session.sessionId, path: "/incoming" })).map(
          (entry) => entry.name,
        ),
        [],
      );
      await service.disconnect({ sessionId: session.sessionId });
    } finally {
      try {
        await service?.dispose();
      } finally {
        try {
          await stopDaemon(ftp.child);
        } finally {
          await rm(ftp.scratch, { recursive: true, force: true });
        }
      }
    }
  },
);
