// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseHostSigningIdentity } from "./shortcuts-app-intents-packaging.mjs";
import { resolveNativeSearchPrebuiltPlan } from "../../../scripts/native-search-tools-config.mjs";
import { verifyMachOTargetBytes } from "../../../scripts/native-search-tools-verify.mjs";
import { nativeSearchSourceRecord, readNativeSearchNotices } from "../../../scripts/third-party-notices.mjs";

// SHA-256 of the rg executable before desktop signing in the repository's pinned Apple Silicon archive.
// A stale or edited cache must not be able to vouch for its own executable via SOURCES.json.
const RIPGREP_ARM64_SHA256 = "7c0ab82213ef8ebfa2467b26d55af9b36b6452f73072acdd4596261b99708f55";

export function desktopSearchResources({ repoRoot, platformKey }) {
  assert.equal(platformKey, "darwin-arm64", "Unsupported desktop search target");
  const root = join(repoRoot, "packages", "desktop", "bundled-tools", platformKey);
  return [
    { from: join(root, "orvlet-search"), to: "tools/orvlet-search", filter: ["orvlet-search"] },
    { from: join(root, "ripgrep"), to: "tools/ripgrep", filter: ["rg", "SOURCES.json", "THIRD-PARTY-NOTICES.txt"] },
  ];
}

async function ordinaryDirectory(path) {
  assert.ok((await lstat(path)).isDirectory(), "Expected an ordinary search directory at " + path);
}

async function readResource(path, executable) {
  assert.ok((await lstat(path)).isFile(), "Expected an ordinary search resource at " + path);
  if (executable) await access(path, constants.X_OK);
  const bytes = await readFile(path);
  if (executable) verifyMachOTargetBytes(bytes, path, "arm64");
  return bytes;
}

async function verifiedCopies(resource, resourcesDir, executable) {
  const packaged = join(resourcesDir, resource.to);
  await ordinaryDirectory(resource.from);
  await ordinaryDirectory(packaged);
  assert.deepEqual((await readdir(packaged)).sort(), [...resource.filter].sort(),
    "Unexpected packaged search files in " + resource.to);
  const copies = new Map();
  for (const name of resource.filter) {
    const staged = await readResource(join(resource.from, name), name === executable);
    const actual = await readResource(join(packaged, name), name === executable);
    assert.ok(staged.equals(actual), "Packaged search resource differs from staging: " + name);
    copies.set(name, actual);
  }
  return copies;
}

// The JavaScript tree is excluded from release signing. Inspect nested plugins as well.
const nativeMagic = new Set([0xfeedface, 0xfeedfacf, 0xcafebabe, 0xcafebabf]);

async function assertJavaScriptTree(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    assert.notEqual(entry.name, "orvlet-search", "Native search must be outside the unsigned agent directory");
    assert.notEqual(entry.name, "node_modules", "The JavaScript agent must not bundle a private node_modules tree");
    if (entry.isDirectory()) {
      await assertJavaScriptTree(path);
      continue;
    }
    assert.ok(entry.isFile(), "Expected an ordinary file in the unsigned agent directory at " + path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(4));
      if (bytesRead === 4) {
        assert.ok(!nativeMagic.has(buffer.readUInt32LE()) && !nativeMagic.has(buffer.readUInt32BE()),
          "Native code in unsigned agent directory at " + path);
      }
    } finally {
      await file.close();
    }
  }
}

/** Run after copying and before signing changes the executable bytes. */
export async function assertPackagedSearchTools({ repoRoot, platformKey, resourcesDir }) {
  const [helper, ripgrep] = desktopSearchResources({ repoRoot, platformKey });
  await ordinaryDirectory(resourcesDir);
  await ordinaryDirectory(join(resourcesDir, "tools"));
  const agent = join(resourcesDir, "orvlet");
  await ordinaryDirectory(agent);
  assert.ok((await lstat(join(agent, "orvlet.cjs"))).isFile(), "The agent must be an ordinary JavaScript bundle");
  await assertJavaScriptTree(agent);
  await verifiedCopies(helper, resourcesDir, "orvlet-search");
  const files = await verifiedCopies(ripgrep, resourcesDir, "rg");
  const rg = files.get("rg");
  assert.equal(createHash("sha256").update(rg).digest("hex"), RIPGREP_ARM64_SHA256,
    "Unexpected ripgrep executable for the pinned archive");
  const plan = resolveNativeSearchPrebuiltPlan({ platform: "darwin", arch: "arm64" });
  const artifact = plan.artifacts.find((item) => item.toolId === "ripgrep");
  const { inventory, bytes } = await readNativeSearchNotices(repoRoot, { verify: true });
  const archive = inventory.archives.find((item) =>
    item.toolId === artifact.toolId && item.platform === platformKey &&
    item.version === artifact.version && item.release === artifact.release);
  assert.equal(archive?.sha256, artifact.archiveSha256, "Native notice inventory does not cover the ripgrep archive");
  assert.ok(files.get("THIRD-PARTY-NOTICES.txt").equals(bytes), "Incorrect native search notices");
  const expected = nativeSearchSourceRecord(inventory, artifact, rg);
  assert.ok(files.get("SOURCES.json").equals(Buffer.from(expected)), "Incorrect native search provenance");
}

export function assertSearchToolSignature({ host, helper, entitlements, adHoc = false }) {
  for (const details of [host, helper]) {
    assert.doesNotMatch(details, /linker-signed/u, "A linker signature cannot replace desktop signing");
    const { identity, runtime } = parseHostSigningIdentity(details);
    if (adHoc) {
      assert.equal(identity, "-", "Local ad hoc signing is required for both the app and its tools");
    } else {
      assert.match(identity, /^Developer ID Application: /u, "Developer ID signing is required");
      assert.ok(runtime, "Hardened runtime is required");
      assert.match(details, /^Timestamp=\S.+$/mu, "A secure signing timestamp is required");
    }
  }
  assert.ok(parseHostSigningIdentity(host).identity === parseHostSigningIdentity(helper).identity,
    "Search tool and app signing identities differ");
  // codesign emits either no entitlements or an XML plist with an empty dictionary for native tools.
  const xml = entitlements.trim().replace(/^<\?xml[^>]*>\s*/u, "").replace(/^<!DOCTYPE plist[^>]*>\s*/u, "");
  if (entitlements.trim()) {
    assert.match(xml, /^<plist(?: version="1\.0")?>\s*<dict\s*(?:\/>|>\s*<\/dict>)\s*<\/plist>$/u,
      "Search tools must have empty entitlements");
  }
}

/** Check the sealed app after signing extensions. A valid linker signature alone is insufficient. */
export async function assertSignedPackagedSearchTools({ appPath, adHoc = false }) {
  const run = promisify(execFile);
  const codesign = (...args) => run("/usr/bin/codesign", args, { timeout: 30_000 });
  const describe = async (path) => (await codesign("-dv", "--verbose=4", path)).stderr;
  const host = await describe(appPath);
  const tools = join(appPath, "Contents", "Resources", "tools");
  for (const resource of ["orvlet-search/orvlet-search", "ripgrep/rg"]) {
    const path = join(tools, resource);
    await codesign("--verify", "--strict", path);
    const helper = await describe(path);
    const { stdout: entitlements } = await codesign("-d", "--entitlements", "-", "--xml", path);
    assertSearchToolSignature({ host, helper, entitlements, adHoc });
  }
}
