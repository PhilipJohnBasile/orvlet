#!/usr/bin/env node
// Reachable-copy audit for the English-only interface (AGENTS.md; ledger row 459). Scans built output
// that ships (desktop main/preload/renderer/host/scheduler bundles, the CLI bundle and every runtime
// package's dist) for Han, Hiragana/Katakana and Hangul text, maps every hit back through the source
// map, and separates Orvlet source from third-party code. Usage:
//   node scripts/audit-shipped-copy.mjs [--json out.json]
// Exit code 1 when an Orvlet-authored source contributes CJK text that is neither a declared
// third-party-output matcher nor a declared non-displayed sample, or when a hit cannot be attributed.
import { readdirSync, readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { SourceMapConsumer } = require("source-map-js");
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/**
 * Orvlet files whose CJK text is not interface copy: matchers for text that third-party programs print
 * (herd agent-detection manifests recognize other CLIs' localized status lines). Never shown as Orvlet UI.
 */
const THIRD_PARTY_OUTPUT_MATCHERS = [
  /(^|\/)services\/src\/herd\/manifests\//u,
  /(^|\/)services\/src\/herd\/domain\/bundledManifests\.generated\.ts$/u,
];
/** Orvlet text that is measured, never displayed: the PDF export's CJK font-detection sample. */
const NOT_DISPLAYED = [/(^|\/)ui\/src\/presentation\/presentationPdfPrintExport\.ts$/u];
/** Third-party license notices bundled into a file carry no source position. */
const LICENSE_TEXT = /Copyright|Permission is hereby granted|\(c\)|\d{2,4}-\d{4} .*<[^>]+@/iu;

function* files(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(c?js|mjs|html)$/u.test(name)) yield path;
  }
}

/** Built output that ships: desktop bundles, the CLI bundle and every runtime package's dist. */
const distRoots = [
  ...readdirSync(join(root, "packages")).map((name) => join(root, "packages", name, "dist")),
  ...readdirSync(join(root, "apps/orvlet-cli/packages")).map((name) => join(root, "apps/orvlet-cli/packages", name, "dist")),
];
/**
 * Developer-only tools that no shipped artifact contains (not in electron-builder files or the CLI
 * bundle): the `debug` package is a local MITM request inspector for contributors.
 */
const DEVELOPER_ONLY = [/^apps\/orvlet-cli\/packages\/debug\//u];
const bundles = [...files(join(root, "packages/desktop/out")), ...distRoots.flatMap((dir) => [...files(dir)])]
  .filter((path) => !/(^|\/)(test|tests|__tests__)\//u.test(relative(root, path)))
  .filter((path) => !DEVELOPER_ONLY.some((pattern) => pattern.test(relative(root, path))));

const report = { scannedFiles: 0, orvlet: [], notDisplayed: [], thirdPartyOutputMatchers: [], thirdPartyCode: [], thirdPartyLicenseText: [], unmapped: [] };

function sourceOwner(source, mapDir) {
  const index = source.indexOf("node_modules/");
  if (index >= 0) return { kind: "third-party", path: source.slice(index) };
  const cleaned = source.replace(/^webpack:\/\/\/?|^file:\/\//u, "");
  const absolute = cleaned.startsWith("/") ? cleaned : resolve(mapDir, cleaned);
  const inRepo = relative(root, absolute);
  if (!inRepo.startsWith("..")) return { kind: "orvlet", path: inRepo };
  const at = cleaned.search(/(packages|apps)\//u);
  return { kind: "orvlet", path: at >= 0 ? cleaned.slice(at) : cleaned };
}

for (const bundle of bundles) {
  report.scannedFiles++;
  const text = readFileSync(bundle, "utf8");
  CJK.lastIndex = 0;
  const hasCjk = CJK.test(text);
  // matchAll copies lastIndex from the regex; start every line search from 0.
  CJK.lastIndex = 0;
  if (!hasCjk) continue;
  const mapPath = `${bundle}.map`;
  const consumer = existsSync(mapPath) ? new SourceMapConsumer(JSON.parse(readFileSync(mapPath, "utf8"))) : null;
  const seen = new Set();
  text.split("\n").forEach((line, lineIndex) => {
    for (const match of line.matchAll(CJK)) {
      const sample = line.slice(Math.max(0, match.index - 20), match.index + match[0].length + 20).replace(/\s+/gu, " ");
      const position = consumer?.originalPositionFor({ line: lineIndex + 1, column: match.index });
      const entry = { bundle: relative(root, bundle), text: match[0].slice(0, 40), sample: sample.slice(0, 120) };
      if (!position?.source) {
        const key = `${entry.bundle}:${entry.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        (LICENSE_TEXT.test(entry.sample) ? report.thirdPartyLicenseText : report.unmapped).push(entry);
        continue;
      }
      const owner = sourceOwner(position.source, dirname(mapPath));
      const record = { ...entry, source: owner.path, line: position.line };
      const key = `${owner.path}:${position.line}:${entry.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (owner.kind === "third-party") report.thirdPartyCode.push(record);
      else if (THIRD_PARTY_OUTPUT_MATCHERS.some((pattern) => pattern.test(owner.path))) report.thirdPartyOutputMatchers.push(record);
      else if (NOT_DISPLAYED.some((pattern) => pattern.test(owner.path))) report.notDisplayed.push(record);
      else report.orvlet.push(record);
    }
  });
}

const packageOf = (path) => {
  const parts = path.split("/");
  const at = parts.lastIndexOf("node_modules");
  const start = at >= 0 ? at + 1 : 0;
  return parts.slice(start, parts[start]?.startsWith("@") ? start + 2 : start + 1).join("/");
};
const summary = {
  scannedFiles: report.scannedFiles,
  orvletFindings: report.orvlet.length,
  notDisplayedFindings: report.notDisplayed.length,
  thirdPartyOutputMatcherFindings: report.thirdPartyOutputMatchers.length,
  thirdPartyCodeFindings: report.thirdPartyCode.length,
  thirdPartyCodePackages: [...new Set(report.thirdPartyCode.map((entry) => packageOf(entry.source)))].sort(),
  thirdPartyLicenseTextFindings: report.thirdPartyLicenseText.length,
  unmappedFindings: report.unmapped.length,
};
const outIndex = process.argv.indexOf("--json");
if (outIndex > 0) writeFileSync(process.argv[outIndex + 1], JSON.stringify({ summary, ...report }, null, 2));
console.log(JSON.stringify(summary, null, 2));
for (const entry of report.orvlet) console.log(`ORVLET ${entry.source}:${entry.line} ${entry.sample}`);
for (const entry of report.unmapped.slice(0, 20)) console.log(`UNMAPPED ${entry.bundle} ${entry.sample}`);
process.exitCode = report.orvlet.length > 0 || report.unmapped.length > 0 ? 1 : 0;
