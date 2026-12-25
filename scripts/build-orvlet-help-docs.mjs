#!/usr/bin/env node
// Builds the documentation the bundled Orvlet guide skill answers from (specs/orvlet-guide-skill.md,
// ledger row 1682). Deterministic: the same specs give byte-identical output. `--check` fails when
// the checked-in copy is stale instead of writing it.
//
//   node scripts/build-orvlet-help-docs.mjs [--check]
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPrivateFile, stripPrivateBlocks } from "./lib/private-blocks.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPECS = join(ROOT, "specs");
const OUTPUT_DIR = join(ROOT, "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills", "orvlet-guide", "docs");
const MAX_PARAGRAPH_CHARS = 1_500;
// Paragraphs that tell a user where something is: a Settings path, a menu, a slash command or a
// keyboard shortcut.
const USER_FACING = /Settings →|Settings ->|⌘|⇧⌘|`\/[a-z][a-z-]{2,}( [^`]*)?`/u;
// English only and no retired vendor names (the guide plugin's own rule): such paragraphs describe
// migrations of legacy data, not something a user looks for.
const EXCLUDED = /\p{Script=Han}|zcode|z\.ai|zhipu|bigmodel|\bglm\b/iu;
// Internal parity-ledger paths must not appear in bundled guide docs exported in source mode
// (specs/orvlet-guide-skill.md, specs/public-export-pipeline.md).
// How the public copy is made is maintainer work, not a feature of the app.
const MAINTAINER_LINE = /private canonical repository/iu;
// The source page's list of unfinished work is a dated maintainer snapshot; the public list is LEDGER.md.
const UNFINISHED_SECTION = /^## In progress and not yet present$[\s\S]*?(?=^---$)/mu;
const INTERNAL_LEDGER_LINE = /orvlet-parity-ledger|docs\/parity-|parity-workstreams/iu;

export function sanitizeCapabilitiesDoc(text) {
  return text
    .replace(UNFINISHED_SECTION, "")
    .split("\n")
    .filter((line) => !EXCLUDED.test(line) && !MAINTAINER_LINE.test(line))
    .map((line) => {
      if (INTERNAL_LEDGER_LINE.test(line)) {
        const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/u.exec(line);
        const date = dateMatch ? dateMatch[1] : "2026-10-19";
        return `Snapshot generated on ${date}. Feature wording reflects implemented capabilities at that date; check the current specs for the latest status.`;
      }
      if (/^A complete capability reference for Orvlet\b.*parity ledger\b/iu.test(line)) {
        return "A capability reference for Orvlet, the local-first AI workspace. Everything under a capability heading below reflects implemented features as of the snapshot date. Unfinished work is listed in LEDGER.md and the GitHub issues of the Orvlet repository.";
      }
      return line;
    })
    .join("\n");
}

/**
 * The ledger version the capability reference's footer was last checked against: the
 * "checked against ledger vN" stamp on the footer line, or else the first `vN` on that line.
 * Returns null when the document has no footer naming a ledger version.
 */
export function capabilitiesFooterVersion(text) {
  return capabilitiesFooterStamp(text)?.version ?? null;
}

function capabilitiesFooterStamp(text) {
  const footer = text
    .split("\n")
    .reverse()
    .find((line) => /orvlet-parity-ledger/iu.test(line) && /\bv\d+\b/u.test(line));
  if (!footer) return null;
  const checked = /checked against (?:ledger )?v(\d+)(?: on (\d{4}-\d{2}-\d{2}))?/iu.exec(footer);
  if (checked) return { version: Number(checked[1]), date: checked[2] ?? null, stamped: true };
  return { version: Number(/\bv(\d+)\b/u.exec(footer)[1]), date: null, stamped: false };
}

/**
 * The totals sentence near the top of the capability reference: "at vN (YYYY-MM-DD) it counts ...".
 * Returns null when there is none.
 */
export function capabilitiesTotalsVersion(text) {
  const match = /\bat v(\d+) \((\d{4}-\d{2}-\d{2})\) it counts\b/iu.exec(text);
  return match ? { version: Number(match[1]), date: match[2] } : null;
}

/**
 * A reason the capability reference contradicts itself, or null. The page is checked against itself,
 * not against the ledger's current version: the footer's "totals checked against ledger vN on DATE"
 * stamp and the totals sentence ("at vN (DATE) it counts ...") must name the same version and date,
 * so the stamp cannot be bumped without the totals it vouches for. When the ledger manifest's
 * `dataVersion` is given, a stamp newer than the manifest is also a problem (it names a ledger that
 * does not exist). A stamp that merely trails the manifest is not a problem: sealing a new ledger
 * version must not fail the gate. `capabilitiesVersionLag` reports that lag as a notice instead.
 */
export function capabilitiesVersionProblem(text, manifestVersion) {
  const footer = capabilitiesFooterStamp(text);
  if (footer === null) return "docs/orvlet-capabilities.md has no footer naming the ledger version it was checked against";
  if (footer.stamped) {
    const totals = capabilitiesTotalsVersion(text);
    if (!totals) {
      return `docs/orvlet-capabilities.md stamps its totals as checked against ledger v${footer.version}, but has no totals sentence ("at vN (date) it counts ...")`;
    }
    if (totals.version !== footer.version || (footer.date && totals.date !== footer.date)) {
      return `docs/orvlet-capabilities.md stamps its totals as checked against ledger v${footer.version}${footer.date ? ` on ${footer.date}` : ""}, but its totals sentence describes v${totals.version} (${totals.date}); update both together`;
    }
  }
  const manifest = /^v(\d+)$/u.exec(String(manifestVersion ?? "").trim());
  if (manifest && footer.version > Number(manifest[1])) {
    return `docs/orvlet-capabilities.md claims ledger v${footer.version}, newer than docs/parity-data/manifest.json (v${manifest[1]})`;
  }
  return null;
}

/** A notice that the capability reference's totals trail the ledger manifest, or null. Never fatal. */
export function capabilitiesVersionLag(text, manifestVersion) {
  const manifest = /^v(\d+)$/u.exec(String(manifestVersion ?? "").trim());
  const footer = capabilitiesFooterVersion(text);
  if (!manifest || footer === null || footer >= Number(manifest[1])) return null;
  return `note: docs/orvlet-capabilities.md totals describe ledger v${footer}; the ledger is now at v${manifest[1]}. Refresh the totals sentence and footer stamp together when convenient.`;
}

function sections(text) {
  const lines = text.split("\n");
  const title = (lines.find((line) => line.startsWith("# ")) ?? "").replace(/^#\s+/u, "").trim();
  const result = [];
  let heading = title;
  let buffer = [];
  let fence = "";
  const flush = () => {
    if (buffer.length > 0) result.push({ heading, body: buffer.join("\n") });
    buffer = [];
  };
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      buffer.push("");
      continue;
    }
    const match = /^(#{1,4})\s+(.*)$/u.exec(line);
    if (match) {
      flush();
      heading = match[2].trim();
      continue;
    }
    buffer.push(line);
  }
  flush();
  return { title, sections: result };
}

function rewriteSpecLinks(paragraph) {
  // Rewrite relative spec markdown links (e.g. `[label](other.md#anchor)`) to plain inline spec
  // citations so extracted guide docs carry no dangling relative file links.
  return paragraph.replace(
    /\[([^\]]+)\]\((?!https?:\/\/|mailto:|#)([^)\s]+\.md(?:#[^)\s]*)?)\)/gu,
    (_match, label, target) => `${label} (\`specs/${target}\`)`,
  );
}

function paragraphs(body) {
  return body
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter(
      (paragraph) =>
        paragraph &&
        !paragraph.startsWith("```") &&
        USER_FACING.test(paragraph) &&
        !EXCLUDED.test(paragraph) &&
        !INTERNAL_LEDGER_LINE.test(paragraph),
    )
    .map(rewriteSpecLinks)
    .map((paragraph) => (paragraph.length > MAX_PARAGRAPH_CHARS ? `${paragraph.slice(0, MAX_PARAGRAPH_CHARS)} …` : paragraph));
}

export function buildSettingsReference() {
  const files = readdirSync(SPECS).filter((name) => name.endsWith(".md")).sort();
  const out = [
    "# Orvlet settings, commands and shortcuts reference",
    "",
    "Generated from Orvlet's specifications for the bundled Orvlet guide skill. Each entry names its",
    "source as `specs/<file>.md § <section>`; cite that source in answers.",
    "",
  ];
  for (const file of files) {
    const text = readFileSync(join(SPECS, file), "utf8");
    // The Guide ships in the public app, so private specs and private sections never reach it.
    if (isPrivateFile(text)) continue;
    const parsed = sections(stripPrivateBlocks(text, `specs/${file}`));
    for (const section of parsed.sections) {
      const kept = paragraphs(section.body);
      if (kept.length === 0) continue;
      const label = section.heading && section.heading !== parsed.title ? `${parsed.title} — ${section.heading}` : parsed.title || file;
      out.push(`## ${label}`, "", `Source: specs/${file} § ${section.heading || parsed.title || file}`, "", ...kept.flatMap((paragraph) => [paragraph, ""]));
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/**
 * The reference split into parts at entry boundaries, each at most `maxBytes` (UTF-8), so every
 * bundled file stays within the plugin content review's per-file limit (256 KiB,
 * `AUDIT_LIMITS.fileBytes`) and a builtin restore can be reviewed completely. Part 1 is
 * `settings-reference.md`; later parts are `settings-reference-<n>.md`.
 */
export const MAX_REFERENCE_PART_BYTES = 200 * 1024;
export function referencePartName(index) {
  return index === 0 ? "settings-reference.md" : `settings-reference-${index + 1}.md`;
}
export function splitReference(reference, maxBytes = MAX_REFERENCE_PART_BYTES) {
  const lines = reference.replace(/\n$/u, "").split("\n");
  const firstEntry = lines.findIndex((line) => line.startsWith("## "));
  const preamble = firstEntry < 0 ? lines : lines.slice(0, firstEntry);
  const entries = [];
  for (let index = Math.max(firstEntry, 0); firstEntry >= 0 && index < lines.length; ) {
    let end = index + 1;
    while (end < lines.length && !lines[end].startsWith("## ")) end += 1;
    entries.push(lines.slice(index, end));
    index = end;
  }
  const bytes = (text) => Buffer.byteLength(text, "utf8");
  const parts = [];
  let current = [...preamble];
  const flush = () => {
    parts.push(`${current.join("\n").trimEnd()}\n`);
    current = [`# Orvlet settings, commands and shortcuts reference (part ${parts.length + 1})`, ""];
  };
  for (const entry of entries) {
    const candidate = [...current, ...entry].join("\n");
    if (bytes(candidate) + 1 > maxBytes && current.some((line) => line.startsWith("## "))) flush();
    current.push(...entry);
  }
  parts.push(`${current.join("\n").trimEnd()}\n`);
  return parts.map((text, index) => ({ name: referencePartName(index), text }));
}

/**
 * A small index of the reference: one line per entry with its part file and 1-based line number,
 * so a model without a search tool reads the index once and then only the entries it needs (a real
 * local model read the whole reference page by page without it; row 1682, 2026-10-20).
 */
export function buildReferenceIndex(parts) {
  const out = [
    "# Index of the settings reference",
    "",
    "Each heading names a file. Read an entry in that file with `offset` set to the listed",
    "line number and `limit` 40.",
    "",
  ];
  for (const part of parts) {
    out.push(`## ${part.name}`, "");
    part.text.split("\n").forEach((line, index) => {
      if (line.startsWith("## ")) out.push(`${index + 1}: ${line.slice(3)}`);
    });
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

function main() {
  const check = process.argv.includes("--check");
  const parts = splitReference(buildSettingsReference());
  // A public source export carries the finished capability page but not its internal source.
  const capabilitiesPath = join(ROOT, "docs", "orvlet-capabilities.md");
  const capabilitiesSource = existsSync(capabilitiesPath) ? readFileSync(capabilitiesPath, "utf8") : null;
  const outputs = {
    ...Object.fromEntries(parts.map((part) => [part.name, part.text])),
    "index.md": buildReferenceIndex(parts),
    ...(capabilitiesSource === null ? {} : { "capabilities.md": sanitizeCapabilitiesDoc(capabilitiesSource) }),
  };
  // The capability reference must agree with itself (footer stamp and totals sentence). The ledger
  // manifest is internal and absent from a public source export; when present it only bounds the
  // stamp from above, and a stamp that trails it is a notice, never a failure.
  if (check && capabilitiesSource !== null) {
    const manifestPath = join(ROOT, "docs", "parity-data", "manifest.json");
    const manifestVersion = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, "utf8")).dataVersion
      : undefined;
    const problem = capabilitiesVersionProblem(capabilitiesSource, manifestVersion);
    if (problem) {
      console.error(problem);
      process.exit(1);
    }
    const lag = capabilitiesVersionLag(capabilitiesSource, manifestVersion);
    if (lag) console.log(lag);
  }
  let stale = [];
  for (const [name, content] of Object.entries(outputs)) {
    const path = join(OUTPUT_DIR, name);
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current === content) continue;
    if (check) stale.push(name);
    else {
      mkdirSync(OUTPUT_DIR, { recursive: true });
      writeFileSync(path, content);
    }
  }
  // A part left over from a longer earlier reference is stale too.
  for (const name of existsSync(OUTPUT_DIR) ? readdirSync(OUTPUT_DIR) : []) {
    if (!/^settings-reference(?:-\d+)?\.md$/u.test(name) || name in outputs) continue;
    if (check) stale.push(name);
    else rmSync(join(OUTPUT_DIR, name));
  }
  if (stale.length > 0) {
    console.error(`The Orvlet guide docs are stale: ${stale.join(", ")}. Run node scripts/build-orvlet-help-docs.mjs.`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
