#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// IP provenance inventory for diligence (specs/release-provenance-sbom.md, "Provenance report"):
// contributors by commit authorship and co-author trailers, upstream ZCode import boundary, SPDX
// license headers and copyright holders in first-party trees, and whether every third-party
// copyright found there is covered by the checked-in third-party inventory. Reads one commit
// through read-only git plumbing; no network. Records names only, never e-mail addresses.
//
//   node scripts/provenance-report.mjs [--commit HEAD] [--repo <dir>] [--write <file>]
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// website/NOTICE says "The Orvlet contributors" and wraps the owner's own copyright across
// two lines ("Copyright 2026 Philip" / "John Basile"); both are first-party, not third-party claims.
const FIRST_PARTY_HOLDERS = [/Orvlet contributors/i, /Philip John Basile/i, /^2026 Philip$/i, /Z\.AI Co\., Ltd/i];
// Inventory documents and the directory their relative patch paths resolve against.
const INVENTORY_FILES = [
  ["third-party/inventory.json", ""],
  ["third-party/copied-components.json", ""],
  ["third-party/embedded-components.json", ""],
  ["third-party/orvlet-engine/sources.json", "packages/desktop/native/orvlet-engine"],
];

const run = (repo, args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
function gitMaybe(repo, args) {
  try { return run(repo, args); } catch (error) { if (error.status === 1) return ""; throw error; }
}

/**
 * Every repository path an inventory document says it covers: `roots`/`paths` arrays and
 * `adaptedSource` strings (repository-relative), and `localPatches[].file` (relative to `base`).
 */
export function collectRoots(value, out = new Set(), base = "") {
  const add = (p) => out.add(p.replace(/\/$/, ""));
  if (Array.isArray(value)) for (const item of value) collectRoots(item, out, base);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if ((key === "roots" || key === "paths") && Array.isArray(child)) {
        for (const p of child) if (typeof p === "string") add(p);
      } else if (key === "adaptedSource" && typeof child === "string") {
        add(child);
      } else if (key === "localPatches" && Array.isArray(child)) {
        for (const patch of child) if (typeof patch?.file === "string") add(base ? `${base}/${patch.file}` : patch.file);
      } else {
        collectRoots(child, out, base);
      }
    }
  }
  return out;
}

const covered = (path, roots) => [...roots].some((root) => path === root || path.startsWith(`${root}/`));

/** Parse `git grep -n` output limited to header lines (line number <= maxLine). */
export function headerHits(output, commit, maxLine) {
  const hits = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    const rest = line.startsWith(`${commit}:`) ? line.slice(commit.length + 1) : line;
    const match = rest.match(/^(.+?):(\d+):(.*)$/);
    if (match && Number(match[2]) <= maxLine) hits.push({ path: match[1], text: match[3] });
  }
  return hits;
}

export function normalizeHolder(text) {
  return text.replace(/^.*?Copyright\s*(?:\(c\)\s*|©\s*)?/i, "").replace(/\s*(\*\/|-->|#).*$/, "")
    .replace(/[.\s]+$/, "").replace(/\s+/g, " ").slice(0, 120);
}

export function buildReport({ repo, commit, config, inventories }) {
  const sha = run(repo, ["rev-parse", `${commit}^{commit}`]).trim();
  const upstreamSet = new Set(config.upstream?.lastImportCommit
    ? run(repo, ["rev-list", config.upstream.lastImportCommit]).split("\n").filter(Boolean) : []);
  const log = run(repo, ["log", "--format=%H%x1f%an%x1f%aI%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)%x1e", sha]);
  const authors = new Map();
  const assistants = new Map();
  const assistantPattern = new RegExp(config.assistantTrailerPattern ?? "^$");
  let total = 0; let upstream = 0;
  for (const record of log.split("\x1e")) {
    const [hash, name, date, trailers = ""] = record.replace(/^\n/, "").split("\x1f");
    if (!hash) continue;
    total += 1;
    const isUpstream = upstreamSet.has(hash);
    if (isUpstream) upstream += 1;
    const entry = authors.get(name) ?? { name, commits: 0, upstreamCommits: 0, first: date, last: date };
    entry.commits += 1;
    if (isUpstream) entry.upstreamCommits += 1;
    if (date < entry.first) entry.first = date;
    if (date > entry.last) entry.last = date;
    authors.set(name, entry);
    for (const raw of trailers.split("\x1d")) {
      const coName = raw.replace(/<[^>]*>/g, "").trim();
      if (!coName) continue;
      const kind = assistantPattern.test(coName) ? "assistant" : "person";
      const key = `${kind}:${coName}`;
      assistants.set(key, { name: coName, kind, commits: (assistants.get(key)?.commits ?? 0) + 1 });
    }
  }
  const rights = config.rightsRecords ?? {};
  const contributors = [...authors.values()].sort((a, b) => b.commits - a.commits || (a.name < b.name ? -1 : 1)).map((entry) => ({
    ...entry,
    rightsBasis: rights[entry.name]
      ?? (entry.upstreamCommits === entry.commits ? `upstream ${config.upstream.name} import under ${config.upstream.license}` : null),
  }));

  const roots = config.scanRoots ?? ["."];
  const spdx = headerHits(gitMaybe(repo, ["grep", "-I", "-n", "-E", "SPDX-License-Identifier:", sha, "--", ...roots]), sha, 10);
  const licenses = {};
  const nonApache = [];
  for (const hit of spdx) {
    const id = hit.text.replace(/^.*SPDX-License-Identifier:\s*/, "").replace(/\s*(\*\/|-->|#).*$/, "").trim();
    licenses[id] = (licenses[id] ?? 0) + 1;
    if (id !== config.license) nonApache.push({ path: hit.path, license: id });
  }
  const inventoryRoots = new Set();
  for (const { doc, base = "" } of inventories) collectRoots(doc, inventoryRoots, base);
  const holders = {};
  const thirdParty = [];
  for (const hit of headerHits(gitMaybe(repo, ["grep", "-I", "-n", "-E", "Copyright (\\(c\\) |© ?)?(19|20)[0-9]{2}", sha, "--", ...roots]), sha, 15)) {
    const holder = normalizeHolder(hit.text);
    holders[holder] = (holders[holder] ?? 0) + 1;
    if (!FIRST_PARTY_HOLDERS.some((re) => re.test(holder))) thirdParty.push({ path: hit.path, holder, inventoried: covered(hit.path, inventoryRoots) });
  }
  for (const item of nonApache) item.inventoried = covered(item.path, inventoryRoots);
  const sortObject = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const unrecorded = contributors.filter((c) => !c.rightsBasis).map((c) => c.name);
  return {
    schemaVersion: 1,
    commit: sha,
    product: config.product,
    license: config.license,
    upstream: { ...config.upstream, commitsInHistory: upstream },
    commits: total,
    contributors,
    coAuthors: [...assistants.values()].sort((a, b) => b.commits - a.commits || (a.name < b.name ? -1 : 1)),
    headers: {
      scanRoots: roots,
      spdxLicenses: sortObject(licenses),
      nonProjectLicenseFiles: nonApache.sort(byPath),
      copyrightHolders: sortObject(holders),
      thirdPartyCopyrightFiles: thirdParty.sort(byPath),
    },
    summary: {
      contributorsWithoutRightsRecord: unrecorded,
      thirdPartyFilesNotInInventory: thirdParty.filter((t) => !t.inventoried).length + nonApache.filter((n) => !n.inventoried).length,
      note: "Engineering inventory for legal review; it is not a legal opinion, an assignment or a CLA record.",
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
  const repo = resolve(arg("--repo", resolve(dirname(fileURLToPath(import.meta.url)), "..")));
  const commit = arg("--commit", "HEAD");
  const read = (file) => JSON.parse(run(repo, ["show", `${commit}:${file}`]));
  try {
    const config = read("third-party/provenance-config.json");
    const inventories = INVENTORY_FILES.map(([file, base]) => { try { return { doc: read(file), base }; } catch { return null; } }).filter(Boolean);
    const report = buildReport({ repo, commit, config, inventories });
    const text = `${JSON.stringify(report, null, 2)}\n`;
    const target = arg("--write", null);
    if (target) await writeFile(resolve(target), text); else process.stdout.write(text);
    const s = report.summary;
    process.stderr.write(`provenance: ${report.commits} commits, ${report.contributors.length} authors, ${s.contributorsWithoutRightsRecord.length} without rights record, ${s.thirdPartyFilesNotInInventory} third-party header file(s) not in inventory\n`);
  } catch (error) {
    process.stderr.write(`provenance-report: ${error.message}\n`);
    process.exitCode = 1;
  }
}
