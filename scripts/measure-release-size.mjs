#!/usr/bin/env node
// Release metrics (row 1618): on-disk size breakdown of a packaged macOS Orvlet.app.
//
// Usage: node scripts/measure-release-size.mjs <path/to/Orvlet.app> [artifact ...] [--json out.json]
// Sizes are apparent sizes from `du -sAk` (KiB), reported in MiB. Artifacts (dmg/zip) use
// their byte length. Read-only: nothing is modified.
import { execFile } from "node:child_process";
import { readdir, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const argv = process.argv.slice(2);
const jsonIndex = argv.indexOf("--json");
const jsonOut = jsonIndex >= 0 ? argv[jsonIndex + 1] : null;
const positional = argv.filter((_, index) => jsonIndex < 0 || (index !== jsonIndex && index !== jsonIndex + 1));
const [appPath, ...artifacts] = positional;
if (!appPath) {
  console.error("Usage: measure-release-size.mjs <Orvlet.app> [artifact ...] [--json out.json]");
  process.exit(2);
}

async function duKb(path) {
  try {
    const { stdout } = await execFileAsync("du", ["-sAk", path]);
    return Number.parseInt(stdout.split("\t")[0], 10);
  } catch {
    return null;
  }
}

const mb = (kb) => (kb === null ? null : Math.round((kb / 1024) * 10) / 10);

async function children(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const rows = [];
    for (const entry of entries) {
      const kb = await duKb(join(directory, entry.name));
      rows.push({ name: entry.name, mb: mb(kb), kb });
    }
    return rows.sort((a, b) => (b.kb ?? 0) - (a.kb ?? 0));
  } catch {
    return [];
  }
}

const contents = join(appPath, "Contents");
const resources = join(contents, "Resources");
const report = {
  app: appPath,
  totalMb: mb(await duKb(appPath)),
  frameworksMb: mb(await duKb(join(contents, "Frameworks"))),
  frameworks: await children(join(contents, "Frameworks")),
  macOsMb: mb(await duKb(join(contents, "MacOS"))),
  resourcesMb: mb(await duKb(resources)),
  appAsarMb: mb(await duKb(join(resources, "app.asar"))),
  // Byte length as well: allocated blocks (du) can differ between two copies of the same archive.
  appAsarBytes: await stat(join(resources, "app.asar")).then((info) => info.size, () => null),
  appAsarUnpackedMb: mb(await duKb(join(resources, "app.asar.unpacked"))),
  appAsarUnpacked: (await children(join(resources, "app.asar.unpacked"))).slice(0, 25),
  appAsarUnpackedNodeModules: (await children(join(resources, "app.asar.unpacked", "node_modules"))).slice(0, 25),
  resources: (await children(resources)).slice(0, 40),
  otherContents: (await children(contents)).filter((row) => !["Frameworks", "MacOS", "Resources"].includes(row.name)),
  artifacts: [],
};
for (const artifact of artifacts) {
  try {
    const info = await stat(artifact);
    report.artifacts.push({ name: basename(artifact), bytes: info.size, mb: Math.round((info.size / 1048576) * 10) / 10 });
  } catch {
    report.artifacts.push({ name: basename(artifact), missing: true });
  }
}
const text = `${JSON.stringify(report, null, 2)}\n`;
if (jsonOut) await writeFile(jsonOut, text);
process.stdout.write(text);
