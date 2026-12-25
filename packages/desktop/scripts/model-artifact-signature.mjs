#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const signatureFilename = ".orvlet-signature.json";
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const safePath = (name) => /^[\x20-\x7e]{1,1024}$/u.test(name) && !/[\\:]/u.test(name) && name.split("/").every((part) => part && part !== "." && part !== "..");
const identity = (info) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");

export async function signArtifacts(location, privateKeyFile, publisher) {
  if (!/^[\x20-\x7e]{1,256}$/u.test(publisher) || !publisher.trim()) throw new Error("Publisher must contain 1–256 printable ASCII bytes.");
  location = path.resolve(location);
  const locationInfo = await lstat(location);
  // A `.base` directory bundle is signed as one unit without modifying it: the sidecar sits
  // beside the bundle, the bundle name is the entrypoint and manifest paths are prefixed by it.
  const bundle = location.toLowerCase().endsWith(".base") && locationInfo.isDirectory();
  const gguf = !bundle && (location.toLowerCase().endsWith(".gguf") || locationInfo.isFile());
  const root = gguf || bundle ? path.dirname(location) : location;
  if ((await lstat(root)).isSymbolicLink() || !(await lstat(root)).isDirectory()) throw new Error("Artifact root must be a real directory.");
  const rootReal = await realpath(root), keyReal = await realpath(privateKeyFile);
  if (keyReal === rootReal || keyReal.startsWith(rootReal + path.sep)) throw new Error("Keep the private signing key outside the artifact root.");
  const key = createPrivateKey(await readFile(keyReal));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 private key.");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32);
  let entrypoint = gguf || bundle ? path.basename(location) : ".";
  let names = [];
  const walkBase = bundle ? entrypoint : "";
  async function walk(prefix = walkBase) {
    for (const name of (await readdir(path.join(root, prefix))).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (prefix === walkBase && [".orvlet-model.json", ".DS_Store", ".git"].includes(name)) continue;
      if (prefix === walkBase && !bundle && name === signatureFilename) continue;
      if (!safePath(relative)) throw new Error(`Unsafe artifact path: ${relative}`);
      const info = await lstat(path.join(root, relative));
      if (info.isDirectory()) await walk(relative);
      else if (info.isFile()) names.push(relative);
      else throw new Error(`Symbolic links and nonregular artifacts are refused: ${relative}`);
    }
  }
  if (gguf) {
    const match = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/u.exec(entrypoint);
    if (match) {
      const count = Number(match[3]);
      if (Number(match[2]) !== 1 || count < 1 || count > 256) throw new Error("Sign the primary GGUF shard of a bounded shard set.");
      names = Array.from({ length: count }, (_, index) => `${match[1]}-${String(index + 1).padStart(5, "0")}-of-${match[3]}.gguf`);
    } else names = [entrypoint];
  } else await walk();
  names.sort();
  if (names.length < 1 || names.length > 512) throw new Error("The signed artifact set must contain 1–512 files.");
  const snapshots = new Map(), files = [];
  for (const name of names) {
    if (!safePath(name)) throw new Error("Unsafe artifact path.");
    const target = path.join(root, name), before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsupported signed artifact.");
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (identity(await handle.stat({ bigint: true })) !== identity(before)) throw new Error("Artifact changed before hashing.");
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (identity(await handle.stat({ bigint: true })) !== identity(before)) throw new Error("Artifact changed while hashing.");
      files.push({ path: name, sha256: hash.digest("hex"), size: Number(before.size) });
      snapshots.set(name, identity(before));
    } finally { await handle.close(); }
  }
  for (const [name, snapshot] of snapshots) if (identity(await lstat(path.join(root, name), { bigint: true })) !== snapshot) throw new Error("Artifact set changed before signing.");
  const payload = Buffer.from(canonical({ entrypoint, files, publisher, version: 1 }));
  const signature = sign(null, Buffer.concat([Buffer.from("orvlet.model-artifacts.v1\n"), payload]), key);
  const envelope = canonical({ algorithm: "Ed25519", payload: payload.toString("base64"), publicKey: publicKey.toString("base64"), signature: signature.toString("base64"), version: 1 });
  if (Buffer.byteLength(envelope) > 256 * 1024) throw new Error("Signature manifest exceeds 256 KiB.");
  const destination = path.join(root, gguf || bundle ? entrypoint + signatureFilename : signatureFilename);
  // Exclusive creation preserves an existing signature; updates need a user-managed replacement.
  await writeFile(destination, `${envelope}\n`, { flag: "wx", mode: 0o644 });
  return { signature: destination, fingerprint: hex(publicKey), files: files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, target, key, publisher] = process.argv.slice(2);
  try {
    if (command === "keygen" && target && !key) {
      const pair = generateKeyPairSync("ed25519");
      await writeFile(target, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
      const raw = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
      process.stdout.write(`${JSON.stringify({ fingerprint: hex(raw), publicKey: raw.toString("base64") })}\n`);
    } else if (command === "sign" && target && key && publisher) {
      process.stdout.write(`${JSON.stringify(await signArtifacts(target, key, publisher))}\n`);
    } else throw new Error("Usage: node model-artifact-signature.mjs keygen PRIVATE_KEY.pem | sign MODEL_PATH PRIVATE_KEY.pem 'Publisher label'");
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
