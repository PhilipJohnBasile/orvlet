#!/usr/bin/env node
// Third-party license inventory, notices and check.
//
// Usage:
//   node scripts/licenses.mjs notices   writes THIRD-PARTY-NOTICES.md (exact versions, original copyright and license texts)
//   node scripts/licenses.mjs check     fails (exit 1) when an installed package's license is not on the allowlist
//
// Scope:
// - Inventory: every package installed in any workspace node_modules, including nested versions and symlinks.
// - Notices: third-party-npm.mjs reads the original license files of the exact production dependency versions.
// - The production dependency graph and its exact versions come from the lockfile.
// - The license check covers every installed package (production and development).
import { generateThirdPartyNotices } from "./generate-third-party-notices.mjs";
import { readVerifiedNotices } from "./third-party-notices.mjs";
import { readFile } from "node:fs/promises";
import {
  readWorkspaceProductionGraph,
  scanInstalledPackages,
  missingProductionPackages,
} from "./third-party-npm.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const command = process.argv[2] || "notices";
if (command === "notices") {
  await generateThirdPartyNotices(ROOT);
  process.exit(0);
}

// Classify licenses from the same workspace graph and installed-package scan the notices use, instead of guessing the production scope from package names.
const { required, projects } = await readWorkspaceProductionGraph(ROOT);
const ownNames = new Set(projects.map((project) => project.name));
const installed = new Map();
const MANUAL_LICENSE = {
  "exif-parser": "MIT", // stated in the package's LICENSE.md
  khroma: "MIT", // stated in the package's license file
  semaphore: "MIT", // stated in the License section of the package README
  "css-value": "MIT", // stated in the License section of the package Readme
  "@fig/autocomplete-helpers": "MIT", // stated in the package's LICENSE
};
function normLicense(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(normLicense).join(" OR ");
  return value?.type?.trim() || "(missing)";
}
const scanned = await scanInstalledPackages(ROOT, projects);
missingProductionPackages(required, scanned);
for (const [key, { pkg }] of scanned) {
  if (ownNames.has(pkg.name)) continue;
  installed.set(key, {
    name: pkg.name,
    version: pkg.version,
    license: normLicense(pkg.license ?? pkg.licenses ?? MANUAL_LICENSE[pkg.name]),
    isProd: required.has(key),
  });
}
// ---------- Classification ----------
const GREEN =
  /^(MIT|MIT-0|ISC|BSD-2-Clause|BSD-3-Clause|BSD-4-Clause|0BSD|Unlicense|Apache-2\.0|Zlib|WTFPL|Artistic-2\.0|BlueOak-1\.0\.0|CC0-1\.0|CC-BY-4\.0|CC-BY-3\.0|BSD|Python-2\.0)$/i;
function classify(raw) {
  const s = raw.replace(/[()]/g, " ").trim();
  if (s === "(missing)" || s === "missing" || s === "") return "missing";
  if (/^UNLICENSED|SEE LICEN[CS]E IN|UNKNOWN|N\/A$/i.test(s)) return "unresolved";
  const or = s
    .split(/\s+OR\s+/i)
    .map((x) => x.trim())
    .filter(Boolean);
  if (or.length > 1 && or.some((x) => GREEN.test(x))) return "green";
  const and = s
    .split(/\s+AND\s+/i)
    .map((x) => x.trim())
    .filter(Boolean);
  if (and.length > 1 && and.every((x) => GREEN.test(x))) return "green";
  const t = or[0] || and[0] || s;
  if (/\bAGPL/i.test(t)) return "red-agpl";
  if (/\bLGPL/i.test(t)) return "yellow-lgpl";
  if (/\bGPL/i.test(t)) return "red-gpl";
  if (/^(MPL|EPL|CDDL)/i.test(t)) return "yellow-weak";
  if (/^(BUSL|BSL|Elastic|SSPL|PolyForm|FSL|CAL-1)/i.test(t)) return "red-semiopen";
  if (/^CC-BY-NC/i.test(t)) return "red-nc";
  if (/^CC-BY-(ND|SA)/i.test(t)) return "yellow-cc";
  return GREEN.test(t) ? "green" : "review";
}
for (const r of installed.values()) r.bucket = classify(r.license);

// ---------- Manual review of weak-copyleft build tools (not an exemption from distribution obligations) ----------
const WEAK_ALLOW = [
  [/^lightningcss/, "MPL-2.0 build dependency only; not shipped. Review again if it enters the production graph, which would bring MPL source-availability obligations"],
  // Reviewed 2026-09-25: packages/ui devDependency used only by accessibility tests; not bundled or shipped.
  [/^axe-core$/, "MPL-2.0 development dependency (UI accessibility tests only); not bundled or shipped. Review again if it enters the production graph, which would bring MPL source-availability obligations"],
];
function weakAllowReason(r) {
  if (r.isProd) return null;
  for (const [re, why] of WEAK_ALLOW) if (re.test(r.name)) return why;
  return null;
}

if (command === "check") {
  const bad = [];
  for (const r of installed.values()) {
    if (r.bucket === "green") continue;
    if (r.bucket.startsWith("yellow") && weakAllowReason(r)) continue;
    bad.push(r);
  }
  if (bad.length) {
    console.error(`✗ License check failed: ${bad.length} package(s) are not on the license allowlist:`);
    for (const r of bad.sort((a, b) => a.name.localeCompare(b.name)))
      console.error(`  [${r.bucket}] ${r.name}@${r.version} → ${r.license}`);
    console.error("\nTo fix: replace the dependency, or record a manual review decision in WEAK_ALLOW in scripts/licenses.mjs.");
    process.exit(1);
  }
  await readVerifiedNotices(ROOT, { requireComplete: process.argv.includes("--strict") });
  const reviewRequired =
    JSON.parse(await readFile(path.join(ROOT, "third-party/inventory.json"), "utf8"))
      .reviewRequired ?? [];
  if (reviewRequired.length)
    console.warn(
      `! ${reviewRequired.length} third-party record(s) still need review or verification (see third-party/README.md). Run node scripts/licenses.mjs check --strict before a release; passing this basic check does not establish compliance.`,
    );
  const n = installed.size;
  console.log(
    `✓ License identifiers and notice freshness check passed: ${n} packages (${[...installed.values()].filter((r) => r.bucket.startsWith("yellow")).length} weak-copyleft build dependencies accepted by manual review). Open distribution evidence is listed in third-party/README.md.`,
  );
} else {
  console.error("Usage: node scripts/licenses.mjs [notices|check [--strict]]");
  process.exit(2);
}
