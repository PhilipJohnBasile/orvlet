// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Fail-closed macOS Developer ID signing, Apple notarization, stapling,
// verification, and release-stage.mjs orchestration.
// Governing spec: specs/release-distribution.md. Node standard library only.
import { createPrivateKey } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parseDeveloperIdIdentities } from "./developer-id-identities.mjs";
import {
  checkAsset,
  DEFAULT_RELEASES_REPO,
  feedPublicKeyBase64,
  parseAssetBaseUrl,
  readEmbeddedOfficialPublicKey,
  stageRelease,
} from "./release-stage.mjs";

const execFileAsync = promisify(execFile);

export class ReleaseSignError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

async function defaultExec(file, args, options = {}) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  return { stdout, stderr };
}

function assertOutsideRepo(outDir, repoRoot) {
  const absOut = resolve(outDir);
  const absRepo = resolve(repoRoot);
  const rel = relative(absRepo, absOut);
  const inside = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
  if (inside) throw new ReleaseSignError(`--out must be outside the repository: ${absOut}`);
  return absOut;
}

/** Validate an Ed25519 private key file (regular file, not group/other readable, Ed25519). */
export async function validateFeedKeyFile(keyPath) {
  const absPath = resolve(keyPath);
  const info = await lstat(absPath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    throw new ReleaseSignError(`--feed-key must be a regular file: ${absPath}`);
  }
  if ((info.mode & 0o077) !== 0) {
    throw new ReleaseSignError(`--feed-key permissions are too open (${(info.mode & 0o777).toString(8)}); run chmod 600 ${absPath}`);
  }
  let key;
  try {
    key = createPrivateKey(await readFile(absPath));
  } catch (error) {
    throw new ReleaseSignError(`--feed-key is not a valid private key: ${error.message}`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new ReleaseSignError(`--feed-key must be an Ed25519 key, got ${key.asymmetricKeyType}`);
  }
  return absPath;
}

/** Resolve one unique Developer ID Application signing identity unless supplied explicitly. */
export async function resolveSigningIdentity(explicitIdentity, execFn = defaultExec) {
  if (explicitIdentity?.trim()) return explicitIdentity.trim();
  const { stdout } = await execFn("security", ["find-identity", "-v", "-p", "codesigning"]);
  const identities = parseDeveloperIdIdentities(stdout);
  if (identities.length === 0) {
    throw new ReleaseSignError("no valid Developer ID Application identity found in Keychain (pass --identity explicitly)");
  }
  if (identities.length > 1) {
    throw new ReleaseSignError(
      `multiple Developer ID Application identities found (${identities.map((i) => i.name).join("; ")}); pass --identity explicitly`,
    );
  }
  return identities[0].name;
}

/**
 * Validate inputs, build the ordered sign/notarize/staple/verify/stage plan,
 * and execute it unless `dryRun` is true. Never uploads or creates a GitHub Release.
 */
export async function signAndStageRelease(options) {
  const repoRoot = resolve(options.repoRoot);
  const execFn = options.exec ?? defaultExec;
  const stageFn = options.stageRelease ?? stageRelease;
  const dryRun = Boolean(options.dryRun);
  const skipNotarize = Boolean(options.skipNotarize);
  const releasesRepo = options.releasesRepo?.trim() || DEFAULT_RELEASES_REPO;

  if (!options.dmg) throw new ReleaseSignError("--dmg <Orvlet.dmg> is required", 2);
  if (!options.out) throw new ReleaseSignError("--out <dir> is required", 2);
  if (!options.feedKey) throw new ReleaseSignError("--feed-key <release-feed-private.pem> is required", 2);
  if (!skipNotarize && !options.notaryProfile?.trim()) {
    throw new ReleaseSignError("--notary-profile <keychain-profile> is required (or pass --skip-notarize)", 2);
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(releasesRepo)) {
    throw new ReleaseSignError(`--releases-repo must be owner/name, got "${releasesRepo}"`, 2);
  }

  const outDir = assertOutsideRepo(options.out, repoRoot);
  const existing = await readdir(outDir).catch(() => null);
  if (existing && existing.length > 0) {
    throw new ReleaseSignError(`--out must be absent or empty: ${outDir}`);
  }

  const dmgPath = resolve(options.dmg);
  await checkAsset(dmgPath, "desktop-dmg").catch((error) => {
    throw new ReleaseSignError(error.message);
  });

  const zipPath = options.zip ? resolve(options.zip) : undefined;
  if (zipPath) {
    await checkAsset(zipPath, "desktop-zip").catch((error) => {
      throw new ReleaseSignError(error.message);
    });
  }

  if (options.assetBaseUrl !== undefined) {
    try {
      parseAssetBaseUrl(options.assetBaseUrl);
    } catch (error) {
      throw new ReleaseSignError(error.message);
    }
  }

  const feedKeyPath = await validateFeedKeyFile(options.feedKey);
  if (releasesRepo === DEFAULT_RELEASES_REPO && !options.allowUnmatchedFeedKey) {
    const embeddedPublicKey = await readEmbeddedOfficialPublicKey(repoRoot);
    const derivedPublicKey = feedPublicKeyBase64(createPrivateKey(await readFile(feedKeyPath)));
    if (embeddedPublicKey === "") {
      throw new ReleaseSignError(
        "packages/shared/src/release-feed.ts has an empty OFFICIAL_RELEASE_FEED.publicKey; embed the public key and rebuild before signing and notarizing",
      );
    }
    if (embeddedPublicKey !== null && embeddedPublicKey !== derivedPublicKey) {
      throw new ReleaseSignError(
        `--feed-key public key (${derivedPublicKey}) does not match OFFICIAL_RELEASE_FEED.publicKey (${embeddedPublicKey}) in packages/shared/src/release-feed.ts`,
      );
    }
  }
  const identity = await resolveSigningIdentity(options.identity, execFn);
  const appPath = options.app ? resolve(options.app) : undefined;
  if (appPath) {
    const info = await lstat(appPath).catch(() => null);
    if (!info || !info.isDirectory()) throw new ReleaseSignError(`--app must be an existing .app bundle: ${appPath}`);
  }

  const commands = [];
  if (appPath) {
    // Pre-notarization checks deep code signing only; spctl Gatekeeper validation runs after notarization.
    commands.push({
      step: "verify-codesign-app",
      cmd: "codesign",
      args: ["--verify", "--deep", "--strict", "--verbose=2", appPath],
    });
  }
  commands.push({
    step: "codesign-dmg",
    cmd: "codesign",
    args: ["--sign", identity, "--timestamp", "--force", dmgPath],
  });
  if (!skipNotarize) {
    commands.push({
      step: "notarize-dmg",
      cmd: "xcrun",
      args: ["notarytool", "submit", dmgPath, "--keychain-profile", options.notaryProfile.trim(), "--wait"],
    });
    commands.push({
      step: "staple-dmg",
      cmd: "xcrun",
      args: ["stapler", "staple", dmgPath],
    });
    commands.push({
      step: "validate-staple",
      cmd: "xcrun",
      args: ["stapler", "validate", dmgPath],
    });
    if (appPath) {
      commands.push({
        step: "doctor-app",
        cmd: "bash",
        args: [join(repoRoot, "scripts", "doctor-macos-release-app.sh"), appPath],
      });
    }
  }
  commands.push({
    step: "verify-codesign-dmg",
    cmd: "codesign",
    args: ["--verify", "--strict", "--verbose=2", dmgPath],
  });

  const stageOptions = {
    root: repoRoot,
    dmg: dmgPath,
    ...(zipPath ? { zip: zipPath } : {}),
    out: outDir,
    feedKey: feedKeyPath,
    ...(options.previousFeed ? { previousFeed: resolve(options.previousFeed) } : {}),
    ...(options.notes ? { notes: resolve(options.notes) } : {}),
    releasesRepo,
    ...(options.assetBaseUrl !== undefined ? { assetBaseUrl: options.assetBaseUrl } : {}),
    requireNotarized: !skipNotarize,
    ...(options.allowDirty ? { allowDirty: true } : {}),
    ...(options.allowUnmatchedFeedKey ? { allowUnmatchedFeedKey: true } : {}),
  };

  if (dryRun) {
    return {
      status: "dry-run",
      identity,
      releasesRepo,
      dmgPath,
      ...(zipPath ? { zipPath } : {}),
      outDir,
      requireNotarized: !skipNotarize,
      commands,
    };
  }

  // Fail closed on dirty working tree BEFORE spending time on codesign or Apple notarization.
  if (!options.allowDirty) {
    const { stdout: statusOut } = await execFn("git", ["-C", repoRoot, "status", "--porcelain"]);
    if (statusOut.trim().length > 0) {
      throw new ReleaseSignError(
        "working tree has uncommitted changes; commit first or pass --allow-dirty before signing and notarizing",
      );
    }
  }

  for (const item of commands) {
    await execFn(item.cmd, item.args, { cwd: repoRoot });
  }
  const provenance = await stageFn(stageOptions);
  return {
    status: "staged",
    identity,
    releasesRepo,
    dmgPath,
    ...(zipPath ? { zipPath } : {}),
    outDir,
    requireNotarized: !skipNotarize,
    commandsExecuted: commands.map((c) => c.step),
    provenance,
  };
}
