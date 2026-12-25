#!/usr/bin/env node
// Release-owner tooling for the pinned Node.js runtimes of remote hosts
// (specs/ssh-remote-workspaces.md, "Node.js runtime on demand").
//
//   node scripts/pin-remote-node-runtimes.mjs verify
//     Offline. Verifies the committed SHASUMS256.txt signature with gpgv against the committed
//     Node.js release keyring, and that every archive SHA-256 and the SHASUMS256.txt SHA-256 in
//     REMOTE_NODE_RUNTIME_MANIFEST match the signed file. Exit 0 only when all of that holds.
//
//   node scripts/pin-remote-node-runtimes.mjs fetch <scratch-dir> [platform ...]
//     Network. Downloads SHASUMS256.txt(.sig) and the named archives (default: all four) from the
//     manifest's distribution into <scratch-dir>, checks size and SHA-256 against the manifest,
//     unpacks bin/node and checks its pinned SHA-256. Prints a JSON report; writes nothing in the repo.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { REMOTE_NODE_RUNTIME_MANIFEST, REMOTE_NODE_RUNTIME_PLATFORMS, parseRemoteNodeRuntimeManifest } = await import(
  join(root, "packages/server/src/remote/remoteNodeRuntimeManifest.ts")
);

const manifest = parseRemoteNodeRuntimeManifest(REMOTE_NODE_RUNTIME_MANIFEST);
export const distEvidenceDir = join(root, "third-party", "runtime", `node-v${manifest.version}-dist`);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** Parses SHASUMS256.txt into a Map of file name to SHA-256. */
export function parseShasums(text) {
  const entries = new Map();
  for (const line of text.split("\n")) {
    const match = /^([a-f0-9]{64}) {2}(\S+)$/u.exec(line.trim());
    if (match) entries.set(match[2], match[1]);
  }
  return entries;
}

/** Compares the manifest with a SHASUMS256.txt text; returns the list of mismatches. */
export function compareManifestWithShasums(text, pinned = manifest) {
  const problems = [];
  if (sha256(Buffer.from(text, "utf8")) !== pinned.shasumsSha256) problems.push("SHASUMS256.txt SHA-256 differs from shasumsSha256");
  const entries = parseShasums(text);
  for (const platform of REMOTE_NODE_RUNTIME_PLATFORMS) {
    const pin = pinned.platforms[platform];
    const listed = entries.get(pin.archive);
    if (listed !== pin.archiveSha256) problems.push(`${pin.archive}: manifest ${pin.archiveSha256}, SHASUMS256.txt ${listed ?? "missing"}`);
  }
  return problems;
}

async function findGpgv() {
  for (const candidate of ["/opt/homebrew/bin/gpgv", "/usr/local/bin/gpgv", "/usr/bin/gpgv"]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** gpgv against the committed keyring; returns { ok, output } or { ok: false, unavailable: true }. */
export async function verifyShasumsSignature(dir = distEvidenceDir) {
  const gpgv = await findGpgv();
  if (!gpgv) return { ok: false, unavailable: true, output: "gpgv is not installed" };
  const home = await mkdtemp(join(process.env.TMPDIR || "/tmp", "orvlet-gpgv-"));
  try {
    const { stderr } = await exec(gpgv, ["--keyring", join(dir, "nodejs-release-keys.kbx"), join(dir, "SHASUMS256.txt.sig"), join(dir, "SHASUMS256.txt")], {
      env: { ...process.env, GNUPGHOME: home },
    });
    return { ok: true, output: stderr.trim() };
  } catch (error) {
    return { ok: false, output: String(error.stderr || error.message).trim() };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function verify() {
  const text = await readFile(join(distEvidenceDir, "SHASUMS256.txt"), "utf8");
  const problems = compareManifestWithShasums(text);
  const signature = await verifyShasumsSignature();
  console.log(JSON.stringify({ version: manifest.version, problems, signature }, null, 2));
  if (problems.length > 0 || !signature.ok) process.exit(1);
}

async function fetchOnce(url) {
  const response = await fetch(url, { redirect: "manual" });
  if (response.status !== 200) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchAndCheck(scratch, platforms) {
  await mkdir(scratch, { recursive: true });
  const base = `${manifest.distBaseUrl}/v${manifest.version}`;
  const shasums = await fetchOnce(`${base}/SHASUMS256.txt`);
  const signature = await fetchOnce(`${base}/SHASUMS256.txt.sig`);
  await writeFile(join(scratch, "SHASUMS256.txt"), shasums);
  await writeFile(join(scratch, "SHASUMS256.txt.sig"), signature);
  const report = { version: manifest.version, shasumsSha256: sha256(shasums), shasumsProblems: compareManifestWithShasums(shasums.toString("utf8")), archives: [] };
  for (const platform of platforms) {
    const pin = manifest.platforms[platform];
    const url = `${base}/${pin.archive}`;
    const archive = await fetchOnce(url);
    const archivePath = join(scratch, pin.archive);
    await writeFile(archivePath, archive);
    const extract = join(scratch, `extract-${platform}`);
    await rm(extract, { recursive: true, force: true });
    await mkdir(extract);
    const member = `node-v${manifest.version}-${platform}/bin/node`;
    await exec("/usr/bin/tar", ["-xJf", archivePath, "-C", extract, member]);
    const binary = await readFile(join(extract, member));
    report.archives.push({
      platform,
      url,
      bytes: (await stat(archivePath)).size,
      sha256: sha256(archive),
      binarySha256: sha256(binary),
      matchesPin: archive.length === pin.archiveBytes && sha256(archive) === pin.archiveSha256 && sha256(binary) === pin.binarySha256,
    });
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.shasumsProblems.length > 0 || report.archives.some((entry) => !entry.matchesPin)) process.exit(1);
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null;
if (entry === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "verify") await verify();
  else if (command === "fetch" && rest[0]) await fetchAndCheck(resolve(rest[0]), rest.length > 1 ? rest.slice(1) : [...REMOTE_NODE_RUNTIME_PLATFORMS]);
  else {
    console.error("usage: pin-remote-node-runtimes.mjs verify | fetch <scratch-dir> [platform ...]");
    process.exit(2);
  }
}
