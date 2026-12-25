// SPDX-License-Identifier: Apache-2.0
// The original CLIP JPEG processor uses this pinned public native decoder.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../../scripts/spawn-command.mjs";

export const JPEG_VERSION = "3.1.4.1";
export const JPEG_ARCHIVE_BYTES = 2_528_617;
export const JPEG_ARCHIVE_SHA256 = "ecae8008e2cc9ade2f2c1bb9d5e6d4fb73e7c433866a056bd82980741571a022";
export const JPEG_ARCHIVE_URL = `https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/${JPEG_VERSION}/libjpeg-turbo-${JPEG_VERSION}.tar.gz`;
const buildIdentity = `${JPEG_VERSION}/arm64-macos27-static-neon-v1`;
const installedFiles = ["lib/libjpeg.a", "include/jpeglib.h", "include/jconfig.h", "include/jmorecfg.h", "include/jerror.h"];

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

export async function verifyJPEGArchive(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size !== JPEG_ARCHIVE_BYTES || await sha256(path) !== JPEG_ARCHIVE_SHA256) {
    throw new Error("The libjpeg-turbo source archive does not match the pinned original release.");
  }
}

export async function verifyJPEGInstall(prefix) {
  try {
    const receipt = JSON.parse(await readFile(join(prefix, "receipt.json"), "utf8"));
    if (receipt.identity !== buildIdentity || receipt.archiveSha256 !== JPEG_ARCHIVE_SHA256) return false;
    for (const name of installedFiles) {
      if (await sha256(join(prefix, name)) !== receipt.files?.[name]) return false;
    }
    return true;
  } catch { return false; }
}

/** Build-time only. Runtime inference never downloads or executes a decoder dependency. */
export async function prepareOrvletJPEG({ packageDir, cmake, log = console.log, environment = process.env }) {
  const directory = join(packageDir, ".build", "jpeg", JPEG_VERSION);
  const prefix = join(directory, "install");
  if (await verifyJPEGInstall(prefix)) return prefix;
  await mkdir(directory, { recursive: true });
  const archive = join(directory, `libjpeg-turbo-${JPEG_VERSION}.tar.gz`);
  if (!(await stat(archive).catch(() => null))) {
    const partial = `${archive}.partial`;
    try {
      if (environment.ORVLET_ENGINE_JPEG_ARCHIVE) {
        await verifyJPEGArchive(environment.ORVLET_ENGINE_JPEG_ARCHIVE);
        await copyFile(environment.ORVLET_ENGINE_JPEG_ARCHIVE, partial);
      } else {
        log(`downloading pinned libjpeg-turbo ${JPEG_VERSION} source`);
        const response = await fetch(JPEG_ARCHIVE_URL, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok || !response.body) throw new Error(`libjpeg-turbo download failed: HTTP ${response.status}`);
        const reader = response.body.getReader();
        const chunks = [];
        let count = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            count += value.byteLength;
            if (count > JPEG_ARCHIVE_BYTES) throw new Error("libjpeg-turbo download exceeded its pinned byte length.");
            chunks.push(value);
          }
        } finally { await reader.cancel(); }
        await writeFile(partial, Buffer.concat(chunks));
      }
      await verifyJPEGArchive(partial);
      await rename(partial, archive);
    } finally { await rm(partial, { force: true }); }
  }
  await verifyJPEGArchive(archive);
  const source = join(directory, `libjpeg-turbo-${JPEG_VERSION}`);
  // Re-extract the hash-verified official archive when rebuilding, rather than trust edited source.
  await rm(source, { recursive: true, force: true });
  runCommand("/usr/bin/tar", ["-xzf", archive, "-C", directory]);
  const build = join(directory, "build");
  await rm(build, { recursive: true, force: true });
  runCommand(cmake, ["-S", source, "-B", build,
    "-DCMAKE_BUILD_TYPE=Release", `-DCMAKE_INSTALL_PREFIX=${prefix}`,
    "-DCMAKE_INSTALL_LIBDIR=lib", "-DCMAKE_OSX_DEPLOYMENT_TARGET=27.0", "-DCMAKE_OSX_ARCHITECTURES=arm64",
    "-DENABLE_SHARED=OFF", "-DENABLE_STATIC=ON", "-DWITH_TURBOJPEG=OFF", "-DWITH_TOOLS=OFF",
    "-DWITH_TESTS=OFF", "-DWITH_SIMD=ON", "-DREQUIRE_SIMD=ON", "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
  ]);
  runCommand(cmake, ["--build", build, "--target", "jpeg-static", "--parallel", "4"]);
  await rm(prefix, { recursive: true, force: true });
  runCommand(cmake, ["--install", build]);
  const files = {};
  for (const name of installedFiles) files[name] = await sha256(join(prefix, name));
  await writeFile(join(prefix, "receipt.json"), `${JSON.stringify({ identity: buildIdentity, archiveSha256: JPEG_ARCHIVE_SHA256, files }, null, 2)}\n`);
  if (!(await verifyJPEGInstall(prefix))) throw new Error("The built libjpeg-turbo library failed its installed-file verification.");
  log(`built pinned static libjpeg-turbo ${JPEG_VERSION}`);
  return prefix;
}
