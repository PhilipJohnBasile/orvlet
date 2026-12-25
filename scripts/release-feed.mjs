#!/usr/bin/env node
// Release feed signing for the release owner (specs/manual-in-app-updates.md).
//
//   node scripts/release-feed.mjs keygen <directory>
//       Writes release-feed-private.pem (mode 0600, keep it offline) and prints the base64 public key
//       to put in OFFICIAL_RELEASE_FEED.publicKey (packages/shared/src/release-feed.ts).
//   node scripts/release-feed.mjs asset <file>
//       Prints {"sha256": "...", "size": N} for one release file.
//   node scripts/release-feed.mjs sign <feed.json> <private.pem>
//       Writes <feed.json>.sig: the base64 Ed25519 signature over the exact bytes of the feed.
//
// Local only: no network access, nothing is uploaded.
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [command, ...args] = process.argv.slice(2);

async function main() {
  if (command === "keygen" && args[0]) {
    await mkdir(args[0], { recursive: true });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privatePath = join(args[0], "release-feed-private.pem");
    await writeFile(privatePath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    process.stdout.write(`Private key: ${privatePath}\nPublic key: ${raw.toString("base64")}\n`);
    return 0;
  }
  if (command === "asset" && args[0]) {
    const info = await stat(args[0]);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(args[0])) hash.update(chunk);
    process.stdout.write(`${JSON.stringify({ sha256: hash.digest("hex"), size: info.size })}\n`);
    return 0;
  }
  if (command === "sign" && args[0] && args[1]) {
    const feed = await readFile(args[0]);
    JSON.parse(feed.toString("utf8"));
    const key = createPrivateKey(await readFile(args[1]));
    const signature = sign(null, feed, key).toString("base64");
    await writeFile(`${args[0]}.sig`, `${signature}\n`);
    process.stdout.write(`Signed ${args[0]} -> ${args[0]}.sig\n`);
    return 0;
  }
  process.stderr.write("Usage: release-feed.mjs keygen <dir> | asset <file> | sign <feed.json> <private.pem>\n");
  return 2;
}

process.exitCode = await main();
