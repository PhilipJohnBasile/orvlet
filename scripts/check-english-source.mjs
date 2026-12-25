import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HAN = /\p{Script=Han}/u;
/** Full-width and CJK punctuation. Han words were translated away; the punctuation was left behind. */
const FULL_WIDTH = /[\u3000-\u303f\uff01-\uff5e]/u;
/**
 * Model control tokens (`<|im_end|>`, `<｜User｜>`): full-width bars inside angle brackets are model
 * protocol data, so a quoted token is not untranslated prose. Only the token is exempt; the rest of
 * the line is still checked.
 */
const MODEL_CONTROL_TOKEN = /<[\uFF5C|][^<>\n]{0,40}[\uFF5C|]>/gu;
const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const LEGAL_PATH = "THIRD-PARTY-NOTICES.md";
// Exact upstream copyright lines, including original author names. No directory exemption.
// Empty since the debug proxy's vis-timeline dependencies (xss and cssfilter, whose licenses name
// their author in Chinese) became devDependencies and left the shipped notices. A shipped package
// whose notice keeps such a line adds its exact hash and count here.
const COPYRIGHT_COUNTS = new Map();
const digest = (line) => createHash("sha256").update(line).digest("hex");

/**
 * Files that deliberately hold CJK punctuation as data, with the number of lines that may contain it
 * and a structural guard so prose cannot hide behind the exemption.
 */
const FULL_WIDTH_ALLOWLIST = new Map([
  // Regex character classes: CJK punctuation terminates pasted URLs and file paths.
  ["packages/shared/src/conversation-preview-artifacts.ts", { lines: 3, shape: /\/[^/\n]*\u3000|\/[^/\n]*[\u3001\u3002\uff0c\uff1b\uff1a\uff01\uff1f]/u }],
  ["packages/ui/src/lib/assistantPreviewCards.ts", { lines: 5, shape: /\/[^/\n]*[\u3001\u3002\uff0c\uff1b\uff1a\uff01\uff1f]/u }],
  // Historical migration SQL is checksummed against the applied value in the user's database; editing
  // its text (comments included) makes the runner reject the database as tampered.
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0020-provider-model-selection.ts", { lines: 1, shape: /^\s*--/u }],
  // Typing the Chinese enumeration comma at the start of the editor opens the slash menu.
  ["packages/ui/src/LexicalChatInput.tsx", { lines: 1, shape: /CHINESE_SLASH_ALIAS/u }],
  // DeepSeek special tokens contain full-width bars and block characters; they are model protocol data.
  ["packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineReasoningControl.swift", { lines: 1, shape: /\u2581calls\u2581begin|\u2581call\u2581begin/u }],
]);
// Exact reviewed multilingual data lines; changes require renewed review, never a directory exemption.
const DATA_FIXTURES = JSON.parse(readFileSync(new URL("./english-data-fixtures.json", import.meta.url), "utf8"));
const isReviewedData = (path, line) => Object.hasOwn(DATA_FIXTURES[path] ?? {}, digest(line));

const lineAt = (source, offset) => source.slice(0, offset).split("\n").length;

/**
 * Migration sources: their SQL (comments included) is checksummed into every user's database and is
 * immutable once released (specs/standalone-desktop.md, acceptance criterion 17). This checker only
 * reads files and never rewrites anything; no source-rewrite tooling is checked in. Any automated
 * English/source rewrite must skip every path this matches. A finding in one of these files is fixed
 * with an allowlist entry above, never by editing the migration.
 */
export const MIGRATION_SOURCE =
  /(?:^|\/)session-store\/migrations(?:\.ts$|\/)|(?:^|\/)tasksDatabase\/(?:migrations|schema-v1|[\w-]+-v\d+)\.ts$/u;
const MIGRATION_FIX =
  "Migration SQL is immutable once released: add an allowlist entry, never edit the migration.";

/** Inspect source, not user content. Unicode processing itself remains supported. */
export function inspectEnglishSource(path, source) {
  const findings = [];
  const exceptions = [];
  if (HAN.test(path)) findings.push({ path, line: 0, reason: "Han characters in a tracked path" });
  const lines = source.split(/\r?\n/);
  const allowlist = FULL_WIDTH_ALLOWLIST.get(path);
  let allowedFullWidthLines = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (isReviewedData(path, line)) continue;
    if (HAN.test(line)) {
      const hash = digest(line);
      if (path === LEGAL_PATH && COPYRIGHT_COUNTS.has(hash)) exceptions.push(hash);
      else findings.push({ path, line: index + 1, reason: "Untranslated Han text" });
    }
    if (!FULL_WIDTH.test(line)) continue;
    if (allowlist && allowlist.shape.test(line)) {
      allowedFullWidthLines++;
      continue;
    }
    // A line whose only full-width punctuation is a quoted model control token is protocol data.
    if (!FULL_WIDTH.test(line.replace(MODEL_CONTROL_TOKEN, ""))) continue;
    findings.push({ path, line: index + 1, reason: "Untranslated CJK punctuation" });
  }
  if (allowlist && allowedFullWidthLines !== allowlist.lines) {
    findings.push({
      path,
      line: 0,
      reason: `Allowlisted CJK punctuation line count changed: ${allowedFullWidthLines} (expected ${allowlist.lines})`,
    });
  }
  if (CODE.test(path)) {
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    function visit(node) {
      // Regex character classes deliberately use numerical Unicode ranges; they are not copy.
      const literal =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node);
      if (literal && HAN.test(node.text) && !HAN.test(node.getText(ast)) &&
          !isReviewedData(path, lines[lineAt(source, node.getStart(ast)) - 1])) {
        findings.push({
          path,
          line: lineAt(source, node.getStart(ast)),
          reason: "Escaped untranslated string",
        });
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  } else {
    // Catch escaped prose in JSON, Markdown, configuration, and templates without treating
    // an explicit numerical regex range as a translated message.
    for (const match of source.matchAll(/\\u\{([\da-fA-F]{1,6})\}|\\u([\da-fA-F]{4})/g)) {
      const point = Number.parseInt(match[1] ?? match[2], 16);
      if (point > 0x10ffff || !HAN.test(String.fromCodePoint(point))) continue;
      const before = source.slice(Math.max(0, match.index - 1), match.index);
      const after = source.slice(match.index + match[0].length, match.index + match[0].length + 1);
      if (before === "-" || after === "-") continue;
      if (isReviewedData(path, lines[lineAt(source, match.index) - 1])) continue;
      findings.push({
        path,
        line: lineAt(source, match.index),
        reason: "Escaped Han text outside source code",
      });
    }
  }
  for (const match of source.matchAll(/&#(?:x([\da-fA-F]+)|(\d+));/g)) {
    const point = Number.parseInt(match[1] ?? match[2], match[1] ? 16 : 10);
    if (point <= 0x10ffff && HAN.test(String.fromCodePoint(point))) {
      findings.push({ path, line: lineAt(source, match.index), reason: "Han HTML/XML entity" });
    }
  }
  if (MIGRATION_SOURCE.test(path)) for (const finding of findings) finding.fix = MIGRATION_FIX;
  return { findings, exceptions };
}

const RECEIPTS_PREFIX = "docs/parity-workstreams/receipts/";

export function auditEnglishRepository(root) {
  const gitOpts = {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  };
  const trackedPaths = execFileSync("git", ["ls-files", "-z", "--cached"], gitOpts)
    .split("\0")
    .filter(Boolean);
  const untrackedPaths = execFileSync(
    "git",
    ["ls-files", "-z", "--others", "--exclude-standard"],
    gitOpts,
  )
    .split("\0")
    .filter(Boolean);
  let skippedUntrackedReceiptFiles = 0;
  const paths = [...trackedPaths];
  for (const path of untrackedPaths) {
    if (path.startsWith(RECEIPTS_PREFIX)) {
      skippedUntrackedReceiptFiles++;
      continue;
    }
    paths.push(path);
  }
  const findings = [];
  const exceptions = new Map();
  let textFiles = 0;
  let binaryFiles = 0;
  for (const path of new Set(paths)) {
    let bytes;
    try {
      bytes = readFileSync(resolve(root, path));
    } catch (error) {
      // A path that vanished or is a directory (a nested repository or build tree) is not source.
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    let source;
    try {
      source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      binaryFiles++;
      if (HAN.test(path))
        findings.push({ path, line: 0, reason: "Han characters in a binary path" });
      continue;
    }
    textFiles++;
    const result = inspectEnglishSource(path, source);
    findings.push(...result.findings);
    for (const hash of result.exceptions) exceptions.set(hash, (exceptions.get(hash) ?? 0) + 1);
  }
  for (const [hash, expected] of COPYRIGHT_COUNTS) {
    if (exceptions.get(hash) !== expected)
      findings.push({
        path: LEGAL_PATH,
        line: 0,
        reason: `Original copyright line count changed: ${hash}`,
      });
  }
  return {
    textFiles,
    binaryFiles,
    skippedUntrackedReceiptFiles,
    preservedCopyrightLines: [...exceptions.values()].reduce((a, b) => a + b, 0),
    findings,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = auditEnglishRepository(process.cwd());
  console.log(JSON.stringify(report, null, 2));
  if (report.findings.length) process.exitCode = 1;
}
