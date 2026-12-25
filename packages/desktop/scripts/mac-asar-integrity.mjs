import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const entry = "Resources/app.asar";

// The ASAR prefix is a size pickle followed by a string pickle. Electron hashes the
// exact UTF-8 JSON bytes, excluding both length fields and the final alignment padding.
export async function asarHeaderHash(archive) {
  const file = await open(archive, "r");
  try {
    const prefix = Buffer.alloc(16);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    if (bytesRead !== prefix.length) throw new Error("Invalid packaged ASAR header");
    const size = prefix.readUInt32LE(12);
    const aligned = Math.ceil(size / 4) * 4;
    if (size === 0 || size > 64 * 1024 * 1024 ||
        prefix.readUInt32LE(0) !== 4 ||
        prefix.readUInt32LE(4) !== aligned + 8 ||
        prefix.readUInt32LE(8) !== aligned + 4 ||
        (await file.stat()).size < 16 + aligned) {
      throw new Error("Invalid packaged ASAR header");
    }
    const header = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead: count } = await file.read(header, offset, size - offset, 16 + offset);
      if (!count) throw new Error("Truncated packaged ASAR header");
      offset += count;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header));
    if (!parsed?.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      throw new Error("Missing packaged ASAR file table");
    }
    return createHash("sha256").update(header).digest("hex");
  } finally {
    await file.close();
  }
}

async function readIntegrity(plist) {
  const { stdout } = await run("/usr/bin/plutil", [
    "-extract", "ElectronAsarIntegrity", "json", "-o", "-", plist,
  ]);
  const integrity = JSON.parse(stdout);
  if (integrity?.[entry]?.algorithm !== "SHA256" || !/^[0-9a-f]{64}$/iu.test(integrity[entry].hash)) {
    throw new Error("Expected builder SHA256 metadata for Resources/app.asar");
  }
  return integrity;
}

export async function refreshMacAsarIntegrity(resources) {
  const plist = join(resources, "..", "Info.plist");
  const hash = await asarHeaderHash(join(resources, "app.asar"));
  const records = await readIntegrity(plist);
  if (records[entry].hash !== hash) {
    // Replace the dictionary because the archive key itself contains a dot.
    records[entry].hash = hash;
    await run("/usr/bin/plutil", [
      "-replace", "ElectronAsarIntegrity", "-json", JSON.stringify(records), plist,
    ]);
  }
  return checkDigest(plist, hash);
}

export async function verifyMacAsarIntegrity(resources) {
  const hash = await asarHeaderHash(join(resources, "app.asar"));
  return checkDigest(join(resources, "..", "Info.plist"), hash);
}

async function checkDigest(plist, hash) {
  if ((await readIntegrity(plist))[entry].hash !== hash) {
    throw new Error("The final ASAR header does not match the application metadata");
  }
  return hash;
}
