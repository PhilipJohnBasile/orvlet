// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JPEG_ARCHIVE_BYTES, JPEG_ARCHIVE_SHA256, JPEG_VERSION, verifyJPEGArchive, verifyJPEGInstall }
  from "../packages/desktop/scripts/prepare-orvlet-jpeg.mjs";

test("JPEG build rejects altered archives before extraction and never trusts a stamp alone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-jpeg-build-"));
  try {
    const archive = join(directory, "source.tar.gz");
    await writeFile(archive, "wrong archive");
    await assert.rejects(verifyJPEGArchive(archive), /pinned original release/);
    await writeFile(archive, Buffer.alloc(JPEG_ARCHIVE_BYTES));
    await assert.rejects(verifyJPEGArchive(archive), /pinned original release/);
    assert.equal(await verifyJPEGInstall(directory), false);
    const receipt = { identity: `${JPEG_VERSION}/arm64-macos27-static-neon-v1`, archiveSha256: JPEG_ARCHIVE_SHA256, files: {} };
    await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt));
    assert.equal(await verifyJPEGInstall(directory), false);
    await mkdir(join(directory, "lib"));
    await mkdir(join(directory, "include"));
    for (const name of ["lib/libjpeg.a", "include/jpeglib.h", "include/jconfig.h", "include/jmorecfg.h", "include/jerror.h"]) {
      const contents = `synthetic cache fixture: ${name}`;
      await writeFile(join(directory, name), contents);
      receipt.files[name] = createHash("sha256").update(contents).digest("hex");
    }
    await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt));
    assert.equal(await verifyJPEGInstall(directory), true);
    await writeFile(join(directory, "lib/libjpeg.a"), "changed");
    assert.equal(await verifyJPEGInstall(directory), false);
    await writeFile(join(directory, "lib/libjpeg.a"), "synthetic cache fixture: lib/libjpeg.a");
    await rm(join(directory, "include/jconfig.h"));
    assert.equal(await verifyJPEGInstall(directory), false);
    assert.equal(JSON.parse(await readFile(join(directory, "receipt.json"), "utf8")).archiveSha256, JPEG_ARCHIVE_SHA256);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
