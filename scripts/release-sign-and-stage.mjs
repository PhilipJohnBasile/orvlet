#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Sign, notarize, staple, verify, and locally stage one Orvlet macOS release.
// Governing spec: specs/release-distribution.md. Never uploads or publishes.
//
// Usage:
//   node scripts/release-sign-and-stage.mjs --dmg <Orvlet.dmg> [--zip <Orvlet.zip>] --out <dir>
//     --notary-profile <keychain-profile> --feed-key <release-feed-private.pem>
//     [--identity "<Developer ID Application: ...>"] [--previous-feed <feed.json>]
//     [--notes <notes.md>] [--releases-repo <owner/name>] [--asset-base-url <https://.../>]
//     [--app <Orvlet.app>] [--skip-notarize] [--allow-dirty] [--dry-run] [--json]
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReleaseSignError, signAndStageRelease } from "./release-sign-and-stage-lib.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
  "usage: node scripts/release-sign-and-stage.mjs --dmg <Orvlet.dmg> --out <dir> --feed-key <pem> (--notary-profile <profile> | --skip-notarize) [--zip <zip>] [--identity <name>] [--previous-feed <json>] [--notes <md>] [--releases-repo <owner/name>] [--asset-base-url <https://.../>] [--app <Orvlet.app>] [--allow-dirty] [--dry-run] [--json]";

function parseArgs(argv) {
  const options = { repoRoot: REPO_ROOT, dryRun: false, skipNotarize: false, allowDirty: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      i += 1;
      if (i >= argv.length) throw new ReleaseSignError(`${arg} requires a value\n${USAGE}`, 2);
      return argv[i];
    };
    if (arg === "--dmg") options.dmg = nextValue();
    else if (arg === "--zip") options.zip = nextValue();
    else if (arg === "--out") options.out = nextValue();
    else if (arg === "--feed-key") options.feedKey = nextValue();
    else if (arg === "--notary-profile") options.notaryProfile = nextValue();
    else if (arg === "--identity") options.identity = nextValue();
    else if (arg === "--previous-feed") options.previousFeed = nextValue();
    else if (arg === "--notes") options.notes = nextValue();
    else if (arg === "--releases-repo") options.releasesRepo = nextValue();
    else if (arg === "--asset-base-url") options.assetBaseUrl = nextValue();
    else if (arg === "--app") options.app = nextValue();
    else if (arg === "--skip-notarize") options.skipNotarize = true;
    else if (arg === "--allow-dirty") options.allowDirty = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new ReleaseSignError(`unknown argument: ${arg}\n${USAGE}`, 2);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await signAndStageRelease(options);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.status === "dry-run") {
    console.log(`release-sign-and-stage (dry-run) -> ${result.releasesRepo}`);
    console.log(`  identity: ${result.identity}`);
    console.log(`  out:      ${result.outDir}`);
    for (const item of result.commands) {
      console.log(`  [${item.step}] ${item.cmd} ${item.args.join(" ")}`);
    }
    console.log(`  [stage] release-stage.mjs (requireNotarized=${result.requireNotarized})`);
    return;
  }
  console.log(`Staged signed Orvlet ${result.provenance.version} for ${result.releasesRepo} in ${result.outDir}`);
  console.log(`Next: ${join(result.outDir, "OWNER-STEPS.md")}`);
}

main().catch((error) => {
  console.error(`release-sign-and-stage failed: ${error.message}`);
  process.exit(error instanceof ReleaseSignError ? error.exitCode : 1);
});
