import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { createWriteStream } from "node:fs";
import { access, rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import type { ManagedRuntimeArtifact } from "./manifest.js";

const execFile = promisify(execFileCallback);
const INSTALL_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const TAR_EXECUTABLE_PATHS = ["/usr/bin/tar", "/bin/tar"] as const;
const APPROVED_ORIGINS = new Set([
  "https://nodejs.org",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
]);

function assertSafeArchivePath(value: string): void {
  const normalizedSeparators = value.replaceAll("\\", "/");
  if (
    normalizedSeparators.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalizedSeparators) ||
    normalizedSeparators.split("/").some((part) => part === "..")
  ) {
    throw new Error("Runtime archive contains a path outside its installation directory.");
  }
}

export function validatePinnedArtifact(artifact: ManagedRuntimeArtifact): void {
  let artifactUrl: URL;
  try {
    artifactUrl = new URL(artifact.url);
  } catch {
    throw new Error(`The pinned ${artifact.runtime} download URL is invalid.`);
  }
  const expectedOrigin = artifact.runtime === "node" ? "https://nodejs.org" : "https://github.com";
  if (
    artifactUrl.protocol !== "https:" ||
    artifactUrl.origin !== expectedOrigin ||
    artifactUrl.username ||
    artifactUrl.password ||
    artifactUrl.search ||
    artifactUrl.hash
  ) {
    throw new Error(`The pinned ${artifact.runtime} download URL is not approved.`);
  }
  if (!/^[a-f0-9]{64}$/u.test(artifact.sha256)) {
    throw new Error(`The pinned ${artifact.runtime} artifact has an invalid SHA-256 digest.`);
  }
  if (
    !Number.isSafeInteger(artifact.maxBytes) ||
    artifact.maxBytes <= 0 ||
    artifact.maxBytes > 128 * 1024 * 1024
  ) {
    throw new Error(`The pinned ${artifact.runtime} artifact has an invalid size limit.`);
  }
  assertSafeArchivePath(artifact.executableRelativePath);
  if (
    isAbsolute(artifact.executableRelativePath) ||
    artifact.executableRelativePath.split(/[\\/]/u).includes("..")
  ) {
    throw new Error(`The pinned ${artifact.runtime} executable path is invalid.`);
  }
}

async function runTar(args: string[]): Promise<string> {
  let executable: string | null = null;
  for (const candidate of TAR_EXECUTABLE_PATHS) {
    try {
      await access(candidate, constants.X_OK);
      executable = candidate;
      break;
    } catch {
      // Use the other operating-system-owned tar location.
    }
  }
  if (!executable) {
    throw new Error("This Host does not have a system tar utility to unpack managed runtimes.");
  }
  const { stdout } = await execFile(executable, args, {
    timeout: INSTALL_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function extractPinnedTarGz(archivePath: string, destination: string): Promise<void> {
  // Listing and rejecting unsafe paths before extraction prevents an archive from writing outside
  // the staging tree. The archives themselves are also pinned by SHA-256 in the app manifest.
  const listing = await runTar(["-tzf", archivePath]);
  for (const entry of listing.split(/\r?\n/u).filter(Boolean)) assertSafeArchivePath(entry);
  await runTar([
    "-xzf",
    archivePath,
    "-C",
    destination,
    "--strip-components=1",
    "--no-same-owner",
    "--no-same-permissions",
  ]);
}

export async function downloadPinnedArtifact(
  artifact: ManagedRuntimeArtifact,
  targetPath: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  validatePinnedArtifact(artifact);
  const artifactUrl = new URL(artifact.url);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("Runtime download timed out.")),
    DOWNLOAD_TIMEOUT_MS,
  );
  const digest = createHash("sha256");
  let bytes = 0;
  try {
    const allowedOrigins =
      artifactUrl.origin === "https://github.com"
        ? new Set(["https://github.com", "https://release-assets.githubusercontent.com"])
        : new Set([artifactUrl.origin]);
    let requestUrl = artifactUrl;
    let redirects = 0;
    let response: Response;
    while (true) {
      if (
        requestUrl.protocol !== "https:" ||
        requestUrl.username ||
        requestUrl.password ||
        requestUrl.hash ||
        !allowedOrigins.has(requestUrl.origin) ||
        !APPROVED_ORIGINS.has(requestUrl.origin)
      ) {
        throw new Error(
          `The pinned ${artifact.runtime} download redirected to an unapproved origin.`,
        );
      }
      response = await fetchImpl(requestUrl, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
        headers: { accept: "application/octet-stream" },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`The pinned ${artifact.runtime} download exceeded its redirect limit.`);
      }
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) {
        throw new Error(
          `The pinned ${artifact.runtime} download returned a redirect without a location.`,
        );
      }
      const nextUrl = new URL(location, requestUrl);
      if (
        nextUrl.protocol !== "https:" ||
        nextUrl.username ||
        nextUrl.password ||
        nextUrl.hash ||
        !allowedOrigins.has(nextUrl.origin) ||
        !APPROVED_ORIGINS.has(nextUrl.origin)
      ) {
        throw new Error(
          `The pinned ${artifact.runtime} download redirected to an unapproved origin.`,
        );
      }
      requestUrl = nextUrl;
      redirects += 1;
    }
    if (!response.ok || !response.body) {
      throw new Error(
        `The pinned ${artifact.runtime} download failed with HTTP ${response.status}.`,
      );
    }

    const finalUrl = new URL(response.url);
    if (
      finalUrl.protocol !== "https:" ||
      finalUrl.username ||
      finalUrl.password ||
      finalUrl.hash ||
      !allowedOrigins.has(finalUrl.origin) ||
      !APPROVED_ORIGINS.has(finalUrl.origin)
    ) {
      throw new Error(
        `The pinned ${artifact.runtime} download redirected to an unapproved origin.`,
      );
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > artifact.maxBytes) {
      throw new Error(`The pinned ${artifact.runtime} download exceeds its size limit.`);
    }

    const digestStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > artifact.maxBytes) {
          callback(new Error(`The pinned ${artifact.runtime} download exceeds its size limit.`));
          return;
        }
        digest.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      digestStream,
      createWriteStream(targetPath, { flags: "wx", mode: 0o600 }),
      { signal: controller.signal },
    );
    if (digest.digest("hex") !== artifact.sha256) {
      throw new Error(`The pinned ${artifact.runtime} download failed SHA-256 verification.`);
    }
  } catch (error) {
    await rm(targetPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
