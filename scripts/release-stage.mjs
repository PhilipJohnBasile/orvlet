#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Stage one public release locally (specs/release-distribution.md): canonical asset names,
// SHA256SUMS, CycloneDX SBOM, signed manual-update feed, release provenance and the exact owner
// publish command. Local only: no network, no upload, no tag, no push, nothing is notarized.
//
//   node scripts/release-stage.mjs --dmg <Orvlet.dmg> [--zip <Orvlet.zip>] --out <dir>
//     [--feed-key <release-feed-private.pem>] [--previous-feed <orvlet-release-feed.json>]
//     [--notes <notes.md>] [--releases-repo <owner/name>] [--asset-base-url <https://mirror/prefix/>]
//     [--published-at <ISO-8601>] [--require-notarized] [--private-stage] [--allow-review-required] [--allow-dirty]
//     [--skip-license-check]
//
// --asset-base-url is the named binary fallback: asset URLs become <base>/<tag>/<asset> on a public
// HTTPS object-storage mirror instead of GitHub Releases; the feed, signature and checksums are the
// same format, and the base is recorded in the provenance.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serializeSbom } from "./generate-sbom.mjs";
import { resolveReleaseIdentity } from "./release-version.mjs";

export const DEFAULT_RELEASES_REPO = "PhilipJohnBasile/orvlet";
export const ASSET_MAX_BYTES = 2 * 1024 * 1024 * 1024 - 1; // GitHub Releases: each file under 2 GiB.
const FEED = "orvlet-release-feed.json";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Refuse anything that is not a plain, non-empty, correctly typed release file. */
export async function checkAsset(path, kind) {
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error(`${kind} not found: ${path}`);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${kind} must be a regular file, not a link or directory: ${path}`);
  if (info.size <= 0) throw new Error(`${kind} is empty: ${path}`);
  if (info.size > ASSET_MAX_BYTES) throw new Error(`${kind} is ${info.size} bytes; GitHub Releases requires each file under 2 GiB`);
  const handle = await open(path, "r");
  try {
    if (kind === "desktop-dmg") {
      // UDIF disk images end with a 512-byte "koly" trailer.
      const trailer = Buffer.alloc(4);
      if (info.size >= 512) await handle.read(trailer, 0, 4, info.size - 512);
      if (trailer.toString("latin1") !== "koly") throw new Error(`not a UDIF disk image (no koly trailer): ${path}`);
    } else {
      const magic = Buffer.alloc(4);
      await handle.read(magic, 0, 4, 0);
      if (!magic.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw new Error(`not a ZIP archive: ${path}`);
    }
  } finally {
    await handle.close();
  }
  return info.size;
}

/**
 * The mirror base for --asset-base-url: an absolute https URL with no credentials, query or
 * fragment, normalized to end in "/". Asset URLs are `<base><tag>/<asset name>`.
 */
export function parseAssetBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("--asset-base-url needs an https URL");
  const text = value.trim();
  if (text.length > 1024) throw new Error("--asset-base-url is longer than 1,024 characters");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`--asset-base-url is not a valid URL: ${text}`);
  }
  if (url.protocol !== "https:") throw new Error(`--asset-base-url must use https, got ${url.protocol.replace(/:$/, "")}`);
  if (url.username || url.password) throw new Error("--asset-base-url must not contain a user name or password");
  if (url.search || url.hash || /[?#]/.test(text)) throw new Error("--asset-base-url must not have a query or fragment");
  if (!url.hostname) throw new Error("--asset-base-url needs a host");
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return url.toString();
}

/** Read OFFICIAL_RELEASE_FEED.publicKey from packages/shared/src/release-feed.ts, if present. */
export async function readEmbeddedOfficialPublicKey(root) {
  const feedPath = join(root, "packages", "shared", "src", "release-feed.ts");
  const source = await readFile(feedPath, "utf8").catch(() => null);
  if (source === null) return null;
  const match = /\bOFFICIAL_RELEASE_FEED\b[\s\S]*?\bpublicKey\s*:\s*"([^"]*)"/u.exec(source);
  return match ? match[1] : null;
}

/** Base64 of the raw 32-byte Ed25519 public key (the OFFICIAL_RELEASE_FEED.publicKey format). */
export function feedPublicKeyBase64(privateKey) {
  return createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
}

/** Previous signed feed entries (validated shape) so the published feed keeps history. */
export function mergeFeed(previous, entry) {
  const feed = previous ?? { schema: 1, product: "orvlet", releases: [] };
  if (feed.schema !== 1 || feed.product !== "orvlet" || !Array.isArray(feed.releases)) {
    throw new Error("previous feed is not an Orvlet schema-1 release feed");
  }
  if (feed.releases.some((release) => release?.version === entry.version)) {
    throw new Error(`previous feed already lists ${entry.version}; release identities are never reused`);
  }
  const releases = [entry, ...feed.releases];
  if (releases.length > 200) throw new Error("feed would exceed 200 releases");
  return { schema: 1, product: "orvlet", releases };
}

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function readNotarization(dmg) {
  const staple = spawnSync("xcrun", ["stapler", "validate", dmg], { encoding: "utf8" });
  const sig = spawnSync("codesign", ["--verify", "--strict", "--verbose=2", dmg], { encoding: "utf8" });
  const detail = spawnSync("codesign", ["-dv", "--verbose=2", dmg], { encoding: "utf8" });
  const text = `${detail.stdout}${detail.stderr}`;
  return {
    stapled: staple.status === 0,
    codesignValid: sig.status === 0,
    teamIdentifier: text.match(/^TeamIdentifier=(.+)$/m)?.[1] ?? null,
    authority: text.match(/^Authority=(.+)$/m)?.[1] ?? null,
  };
}

function ownerSteps({ out, tag, version, repo, files, assetNames, feedSigned, publicKey, notarization, assetBase, privateStage }) {
  if (privateStage) {
    return [
      `# Private Orvlet ${version} candidate`, "",
      "Hold for owner approval. Keep this directory private. Do not publish these files or create a public tag.",
      "The release addresses are for qualification only.",
      feedSigned ? "Keep the signed feed private." : "The update feed is unsigned. Updates remain unavailable.", "",
      "In this directory run `shasum -a 256 -c SHA256SUMS` before local testing.",
      "Verify the disk image and extracted app with Gatekeeper. Keep the previous install and user data.", "",
    ].join("\n");
  }
  // A mirror release carries the signed feed and records on GitHub; the binaries come from the mirror.
  const released = assetBase ? files.filter((file) => !assetNames.includes(file)) : files;
  const quoted = released.map((file) => `  "${join(out, file)}"`).join(" \\\n");
  const feedUrl = `https://github.com/${repo}/releases/latest/download/${FEED}`;
  const lines = [
    `# Owner steps for Orvlet ${version}`,
    "",
    "Generated by scripts/release-stage.mjs. Nothing below has been run by the tool.",
    "",
  ];
  if (!notarization?.stapled) {
    lines.push("## Before publishing: notarize and re-stage", "",
      "This stage did not verify a stapled notarization ticket. Notarize the disk image, staple it,",
      "then run the stage again with `--require-notarized` (stapling changes the file and its checksum):", "",
      "```sh", 'codesign --sign "Developer ID Application: <name> (<TEAMID>)" --timestamp "<Orvlet.dmg>"',
      'xcrun notarytool submit "<Orvlet.dmg>" --keychain-profile "<profile>" --wait',
      'xcrun stapler staple "<Orvlet.dmg>"', "```", "");
  }
  if (!feedSigned) {
    lines.push("## Before publishing: sign the update feed", "",
      "Re-run the stage with `--feed-key <release-feed-private.pem>` so the signature is part of",
      "SHA256SUMS and the provenance record.", "");
  }
  if (assetBase) {
    const directory = `${assetBase}${tag}/`;
    lines.push("## Upload to the binary mirror (before publishing the feed)", "",
      `Every asset URL in this feed points at the mirror directory \`${directory}\`. Upload every`,
      "staged file except OWNER-STEPS.md there with public read access, served over HTTPS with range",
      "requests. Never overwrite an earlier tag's directory. For example, with rclone configured for",
      "the bucket (`<remote>:<bucket>/<prefix>` is the same place as the base URL):", "",
      "```sh", `rclone copy "${out}" "<remote>:<bucket>/<prefix>/${tag}/" --exclude OWNER-STEPS.md`, "```", "",
      "The assets must then answer at:", "",
      ...assetNames.map((name) => `- ${directory}${name}`), "");
  }
  lines.push("## Publish (one command)", "",
    `Requires the public \`${repo}\` repository (see specs/release-distribution.md, one-time setup).`,
    ...(assetBase
      ? ["The binaries are served from the mirror; this release carries the signed feed, its signature and the", "release records, so the app's feed URL finds the feed that sends it to the mirror."]
      : []),
    "",
    "```sh",
    `gh release create "${tag}" --repo "${repo}" --title "Orvlet ${version}" --notes-file "${join(out, "RELEASE-NOTES.md")}" \\`,
    quoted, "```", "",
    "## After publishing: verify anonymously", "",
    "From a signed-out machine (no gh login), in a checkout of the private repository:", "",
    "```sh",
    `pnpm release:verify-public --feed-url "${feedUrl}" \\`,
    `  --public-key "${publicKey ?? "<base64 release feed public key>"}" --version "${version}" \\`,
    `  --receipt "release-verify-public-${version}.json"`,
    "```", "",
    "It must report `result: \"pass\"` and `scope: \"public\"`. Add `--website-url https://orvlet.app/` once the",
    ...(assetBase
      ? ["site is live, and `--trust-host <host>` only for a CDN host the mirror itself redirects to."]
      : ["site is live."]),
    "",
    "- Update the website download page copy to name this version and its checksums.", "");
  return `${lines.join("\n")}\n`;
}

/** Stage a release into `out`. Returns the provenance record. Writes nothing on failure. */
export async function stageRelease(options) {
  const root = resolve(options.root ?? ROOT);
  const out = resolve(options.out);
  if (out === root || out.startsWith(root + sep)) throw new Error("--out must be outside the repository");
  const existing = await readdir(out).catch(() => null);
  if (existing && existing.length) throw new Error(`--out ${out} must be empty or absent`);

  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const identity = resolveReleaseIdentity(manifest);
  const version = identity.appVersion;
  const tag = `v${version}`;
  const repo = options.releasesRepo ?? DEFAULT_RELEASES_REPO;
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error(`--releases-repo must be owner/name, got ${repo}`);
  const assetBase = options.assetBaseUrl === undefined ? null : parseAssetBaseUrl(options.assetBaseUrl);

  const commit = options.sourceCommit ?? git(root, ["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`source commit must be a full SHA, got ${commit}`);
  const dirty = options.dirty ?? git(root, ["status", "--porcelain"]).length > 0;
  if (dirty && !options.allowDirty) throw new Error("working tree has uncommitted changes; commit first or pass --allow-dirty (recorded)");

  // The public source copy carries this manifest, so its commit is one anybody can look up in the releases repository.
  const publicSource = await readFile(join(root, "export-manifest.json")).then(() => true, () => false);

  const inventory = JSON.parse(await readFile(join(root, "third-party", "inventory.json"), "utf8"));
  const review = (inventory.reviewRequired ?? []).map((item) => item.id);
  if (review.length && !options.allowReviewRequired) {
    throw new Error(`${review.length} third-party records still need license review (${review.join(", ")}); resolve them or pass --allow-review-required (recorded)`);
  }
  const licenseCheckArgs = options.allowReviewRequired ? ["check"] : ["check", "--strict"];
  const licenseCommand = `node scripts/licenses.mjs ${licenseCheckArgs.join(" ")}`;
  let licenseGate = { status: "skipped", command: licenseCommand };
  if (!options.skipLicenseCheck) {
    const run = spawnSync(process.execPath, [join(root, "scripts", "licenses.mjs"), ...licenseCheckArgs], { cwd: root, encoding: "utf8" });
    if (run.status !== 0) {
      const lines = `${run.stderr}\n${run.stdout}`.split("\n").map((line) => line.trim()).filter(Boolean);
      const reason = lines.find((line) => /^(?:\w*Error|Unresolved|Disallowed|License)\b/.test(line)) ?? lines.at(-1) ?? `exit ${run.status}`;
      throw new Error(`license gate failed (${licenseCommand}): ${reason}`);
    }
    licenseGate = { status: "passed", command: licenseCommand };
  }

  const inputs = [["desktop-dmg", options.dmg, "dmg"], ["desktop-zip", options.zip, "zip"]].filter(([, path]) => path);
  if (!inputs.length || !options.dmg) throw new Error("--dmg is required");
  const notarization = options.requireNotarized || options.readNotarization ? (options.readNotarization ?? readNotarization)(resolve(options.dmg)) : null;
  if (options.requireNotarized && !(notarization.stapled && notarization.codesignValid)) {
    throw new Error("--require-notarized: the disk image has no valid stapled notarization ticket or code signature");
  }
  const assets = [];
  for (const [kind, path, ext] of inputs) {
    const size = await checkAsset(resolve(path), kind);
    const name = `Orvlet-${version}-darwin-arm64.${ext}`;
    assets.push({ kind, source: resolve(path), name, size });
  }

  const notes = options.notes ? await readFile(resolve(options.notes), "utf8") : `Orvlet ${version} for Apple Silicon Macs (macOS 27 or later).\n`;
  if (notes.length > 20_000) throw new Error("release notes exceed 20,000 characters");
  const previous = options.previousFeed ? JSON.parse(await readFile(resolve(options.previousFeed), "utf8")) : null;
  const feedKey = options.feedKey ? createPrivateKey(await readFile(resolve(options.feedKey))) : null;
  if (feedKey && feedKey.asymmetricKeyType !== "ed25519") throw new Error("--feed-key must be an Ed25519 private key");
  const publicKey = feedKey ? feedPublicKeyBase64(feedKey) : null;
  if (feedKey && repo === DEFAULT_RELEASES_REPO && !options.allowUnmatchedFeedKey) {
    const embeddedPublicKey = await readEmbeddedOfficialPublicKey(root);
    if (embeddedPublicKey === "") {
      throw new Error(
        "packages/shared/src/release-feed.ts has an empty OFFICIAL_RELEASE_FEED.publicKey; embed the public key and rebuild before staging a signed official release",
      );
    }
    if (embeddedPublicKey !== null && embeddedPublicKey !== publicKey) {
      throw new Error(
        `--feed-key public key (${publicKey}) does not match OFFICIAL_RELEASE_FEED.publicKey (${embeddedPublicKey}) in packages/shared/src/release-feed.ts`,
      );
    }
  }

  await mkdir(out, { recursive: true });
  try {
    for (const asset of assets) {
      await copyFile(asset.source, join(out, asset.name));
      asset.sha256 = await sha256File(join(out, asset.name));
      asset.url = assetBase ? `${assetBase}${tag}/${asset.name}` : `https://github.com/${repo}/releases/download/${tag}/${asset.name}`;
    }
    const entry = {
      version,
      publishedAt: options.publishedAt ?? new Date().toISOString(),
      notes,
      assets: assets.map(({ kind, url, sha256: hash, size }) => ({ kind, platform: "darwin-arm64", url, sha256: hash, size })),
    };
    const feedBytes = Buffer.from(`${JSON.stringify(mergeFeed(previous, entry), null, 2)}\n`);
    if (feedBytes.length > 256 * 1024) throw new Error("feed exceeds 256 KiB");
    await writeFile(join(out, FEED), feedBytes);
    const files = assets.map((asset) => asset.name).concat(FEED);
    if (feedKey) {
      await writeFile(join(out, `${FEED}.sig`), `${sign(null, feedBytes, feedKey).toString("base64")}\n`);
      files.push(`${FEED}.sig`);
    }
    const sbom = serializeSbom(inventory, manifest);
    await writeFile(join(out, "sbom.cdx.json"), sbom);
    await writeFile(join(out, "RELEASE-NOTES.md"), notes);
    files.push("sbom.cdx.json", "RELEASE-NOTES.md");

    const noticeHashes = {};
    for (const file of ["LICENSE", "NOTICE.md", "THIRD-PARTY-NOTICES.md", "TRADEMARK.md"]) {
      noticeHashes[file] = sha256(await readFile(join(root, file)));
    }
    const provenance = {
      schema: 1,
      product: "orvlet",
      version,
      tag,
      packageVersion: identity.packageVersion,
      license: "Apache-2.0",
      derivedFrom: "ZCode, Copyright 2026 Z.AI Co., Ltd, Apache-2.0 (see NOTICE.md)",
      source: { commit, dirty, repository: publicSource ? `https://github.com/${repo}` : "private canonical repository" },
      releasesRepository: repo,
    ...(options.privateStage ? { publication: "private-hold" } : {}),
      distribution: { channel: assetBase ? "mirror" : "github-releases", assetBaseUrl: assetBase },
      platform: "darwin-arm64",
      assets: assets.map(({ name, kind, sha256: hash, size, url }) => ({ name, kind, sha256: hash, size, url })),
      feed: { file: FEED, sha256: sha256(feedBytes), signed: Boolean(feedKey), ...(publicKey ? { publicKey } : {}) },
      sbom: { file: "sbom.cdx.json", format: "CycloneDX 1.5", sha256: sha256(sbom), components: inventory.packages.length, reviewRequired: review },
      licenseGate,
      notices: noticeHashes,
      notarization: notarization ?? { status: "not verified by release-stage; see OWNER-STEPS.md" },
    };
    const provenanceText = `${JSON.stringify(provenance, null, 2)}\n`;
    await writeFile(join(out, "release-provenance.json"), provenanceText);
    files.push("release-provenance.json");
    const sums = [];
    for (const file of files) sums.push(`${await sha256File(join(out, file))}  ${file}`);
    await writeFile(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
    files.push("SHA256SUMS");
    await writeFile(join(out, "OWNER-STEPS.md"), ownerSteps({
      out, tag, version, repo, files, assetNames: assets.map((asset) => asset.name), feedSigned: Boolean(feedKey),
      publicKey, notarization, assetBase, privateStage: options.privateStage,
    }));
    return provenance;
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}

function parseArgs(argv) {
  const flags = new Set(["private-stage", "require-notarized", "allow-review-required", "allow-dirty", "skip-license-check"]);
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) { options[camel] = true; continue; }
    if (!["dmg", "zip", "out", "feed-key", "previous-feed", "notes", "releases-repo", "asset-base-url", "published-at"].includes(key)) throw new Error(`unknown option ${arg}`);
    const value = argv[++i];
    if (!value) throw new Error(`${arg} needs a value`);
    options[camel] = value;
  }
  if (!options.out || !options.dmg) throw new Error("--dmg and --out are required");
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release-stage: ${error.message}\nUsage: see the header of scripts/release-stage.mjs\n`);
    process.exit(2);
  }
  try {
    const provenance = await stageRelease(options);
    const out = resolve(options.out);
    const where = provenance.distribution.channel === "mirror" ? `, assets on the mirror ${provenance.distribution.assetBaseUrl}` : "";
    process.stdout.write(`Staged Orvlet ${provenance.version} in ${out} (${provenance.assets.length} asset(s)${where}, feed ${provenance.feed.signed ? "signed" : "UNSIGNED"}).\nNext: ${join(out, "OWNER-STEPS.md")}\n`);
  } catch (error) {
    process.stderr.write(`release-stage: ${error.message}\nNothing was staged.\n`);
    process.exit(1);
  }
}
