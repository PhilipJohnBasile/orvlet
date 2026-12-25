#!/usr/bin/env node

import { stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

const argv = process.argv.slice(2);

function readArg(name) {
  const index = argv.indexOf(name);
  if (index === -1) {
    return null;
  }
  return argv[index + 1] ?? null;
}

const artifactPath = readArg("--artifact-path");
if (!artifactPath) {
  throw new Error("Usage: audit-bundle-size.mjs --artifact-path <path-to-artifact> [--limit-mb <n>]");
}
const explicitLimitArg = readArg("--limit-mb");
const explicitLimitMb = explicitLimitArg !== null ? Number(explicitLimitArg) : null;
if (explicitLimitArg !== null && (!Number.isFinite(explicitLimitMb) || explicitLimitMb <= 0)) {
  throw new Error(`Invalid --limit-mb value: ${explicitLimitArg}`);
}

const absoluteArtifactPath = resolve(artifactPath);
const limitsMb = {
  default: 300,
  ".dmg": 180,
  ".zip": 180,
};

function formatMiB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

const artifactStat = await stat(absoluteArtifactPath);
const extension = extname(absoluteArtifactPath).toLowerCase();
const limit = explicitLimitMb ?? limitsMb[extension] ?? limitsMb.default;
const sizeMiB = artifactStat.size / 1024 / 1024;

console.log(`Artifact: ${absoluteArtifactPath}`);
console.log(`Type: ${extension || "<no-extension>"}`);
console.log(`Size: ${formatMiB(artifactStat.size)}`);
console.log(`Limit: ${limit} MiB`);

if (sizeMiB > limit) {
  console.error("Bundle size audit failed:");
  console.error(`  - Artifact exceeds ${limit} MiB`);
  process.exit(1);
}
