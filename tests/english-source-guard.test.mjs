import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditEnglishRepository,
  inspectEnglishSource,
  MIGRATION_SOURCE,
} from "../scripts/check-english-source.mjs";

const isPublicSourceExport =
  existsSync(new URL("../export-manifest.json", import.meta.url)) &&
  !existsSync(new URL("../website", import.meta.url));

const han = String.fromCodePoint(0x4e2d, 0x6587);
const escaped = [0x4e2d, 0x6587]
  .map((point) => String.fromCharCode(92) + "u" + point.toString(16))
  .join("");
test("raw first-party prose is rejected in source, comments, documents and paths", () => {
  for (const path of [
    "packages/test.ts",
    "tests/a.test.ts",
    "docs/history.md",
    "arbitrary/new.txt",
  ]) {
    assert.ok(inspectEnglishSource(path, `// ${han}`).findings.length > 0);
  }
  assert.ok(inspectEnglishSource(`docs/${han}.md`, "English").findings.length > 0);
});
test("escaped strings and markup cannot hide untranslated copy", () => {
  for (const [path, source] of [
    ["a.ts", `const message = "${escaped}";`],
    ["a.tsx", `const element = <div title={"${escaped}"} />;`],
    ["a.json", `{"message":"${escaped}"}`],
    ["a.md", escaped],
    ["a.html", [0x4e2d, 0x6587].map((point) => "&" + "#" + point + ";").join("")],
  ])
    assert.ok(inspectEnglishSource(path, source).findings.length > 0, path);
});
test("a reviewed escaped data line is exempt only while it is unchanged", () => {
  const fixtures = JSON.parse(readFileSync(new URL("../scripts/english-data-fixtures.json", import.meta.url), "utf8"));
  const fixturePaths = Object.keys(fixtures).filter(
    (path) => !isPublicSourceExport || existsSync(new URL(`../${path}`, import.meta.url)),
  );
  const stale = fixturePaths.filter((path) => !existsSync(new URL(`../${path}`, import.meta.url)));
  assert.deepEqual(stale, [], `english-data-fixtures.json lists files that no longer exist: ${stale.join(", ")}`);
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z", "--cached"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean),
  );
  const untracked = fixturePaths.filter((path) => !tracked.has(path));
  assert.deepEqual(
    untracked,
    [],
    `english-data-fixtures.json lists untracked files that would break clean checkouts: ${untracked.join(", ")}`,
  );
  const escapedHan = /\\u(?:3[4-9a-f]|[4-9][0-9a-f])[0-9a-f]{2}/iu;
  const candidatePaths = isPublicSourceExport
    ? fixturePaths
    : fixturePaths.filter((path) => path.endsWith(".json"));
  const sample = candidatePaths
    .flatMap((path) =>
      readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
        .split(/\r?\n/u)
        .filter((line) => escapedHan.test(line))
        .map((line) => ({ path, line })),
    )
    .find(({ path, line }) => inspectEnglishSource(path, line).findings.length === 0);
  assert.ok(sample, "a reviewed escaped data line exists");
  assert.ok(inspectEnglishSource(sample.path, `${sample.line} `).findings.length > 0, "an edited line needs a new review");
  assert.ok(inspectEnglishSource("other.json", sample.line).findings.length > 0, "the review is per file");
});
test("supplementary Han blocks are included", () => {
  assert.ok(
    inspectEnglishSource("a.ts", `// ${String.fromCodePoint(0x20000)}`).findings.length > 0,
  );
});
test("Unicode algorithms and arbitrary user content remain supported", () => {
  const expression =
    "const unicodeRange = /[" +
    String.fromCharCode(92) +
    "u4e00-" +
    String.fromCharCode(92) +
    "u9fff]/u;";
  assert.deepEqual(inspectEnglishSource("a.ts", expression).findings, []);
  assert.deepEqual(
    inspectEnglishSource("a.ts", "const text = String.fromCodePoint(0x4e2d);").findings,
    [],
  );
});
test("copyright exceptions are exact and limited to the original notice", () => {
  assert.ok(inspectEnglishSource("THIRD-PARTY-NOTICES.md", `Copyright ${han}`).findings.length > 0);
  assert.ok(inspectEnglishSource("vendor/notice.md", `Copyright ${han}`).findings.length > 0);
});

test("literal null separators cannot hide untranslated source", () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-english-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    writeFileSync(
      join(root, "THIRD-PARTY-NOTICES.md"),
      readFileSync(new URL("../THIRD-PARTY-NOTICES.md", import.meta.url)),
    );
    writeFileSync(
      join(root, "example.ts"),
      `const separator = "${String.fromCodePoint(0)}"; // ${han}`,
    );
    const report = auditEnglishRepository(root);
    assert.ok(
      report.findings.some(
        (finding) => finding.path === "example.ts" && finding.reason === "Untranslated Han text",
      ),
    );
    assert.equal(report.binaryFiles, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("full-width punctuation left behind by translation is rejected", () => {
  const ideographicComma = String.fromCodePoint(0x3001);
  const ideographicFullStop = String.fromCodePoint(0x3002);
  const fullWidthComma = String.fromCodePoint(0xff0c);
  const fullWidthColon = String.fromCodePoint(0xff1a);
  for (const [path, source] of [
    ["packages/a.ts", `// Wire the transport${fullWidthComma}then notify the host${ideographicFullStop}`],
    ["packages/a.ts", `const message = "no provider available${fullWidthColon}${ideographicComma} retry";`],
    ["packages/a.tsx", `const element = <span>{label}${ideographicFullStop}</span>;`],
    ["docs/guide.md", `Prose${fullWidthComma}continued${ideographicFullStop}`],
    [".prettierignore", `build${fullWidthComma}dist`],
  ]) {
    const { findings } = inspectEnglishSource(path, source);
    assert.ok(
      findings.some((finding) => finding.reason === "Untranslated CJK punctuation"),
      `${path} should flag CJK punctuation`,
    );
  }
});

test("the allowlisted CJK data keeps its punctuation and cannot grow", () => {
  const alias = String.fromCodePoint(0x3001);
  const allowed = inspectEnglishSource(
    "packages/ui/src/LexicalChatInput.tsx",
    `const CHINESE_SLASH_ALIAS = "${alias}";`,
  );
  assert.equal(allowed.findings.length, 0);
  const grown = inspectEnglishSource(
    "packages/ui/src/LexicalChatInput.tsx",
    `const CHINESE_SLASH_ALIAS = "${alias}";\nconst prose = "more${alias}text";`,
  );
  assert.ok(grown.findings.some((finding) => finding.reason === "Untranslated CJK punctuation"));
  const wrongCount = inspectEnglishSource(
    "packages/ui/src/lib/assistantPreviewCards.ts",
    `const PATH_END = /path${alias}/u;`,
  );
  assert.ok(wrongCount.findings.some((finding) => finding.reason.includes("line count changed")));
});

test("migration sources are recognized and their findings point to an allowlist, not an edit", () => {
  const migrationPaths = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
    .split("\n")
    .filter((path) =>
      /session-store\/migrations|session\/tasksDatabase\/(?!prepared\.ts$|startup\.ts$|writeBatcher\.ts$)/u.test(path),
    );
  assert.ok(migrationPaths.length > 0);
  for (const path of migrationPaths) assert.match(path, MIGRATION_SOURCE, path);
  assert.doesNotMatch("packages/services/src/session/tasksDatabase/prepared.ts", MIGRATION_SOURCE);
  assert.doesNotMatch("packages/services/src/session/tasksDatabase/writeBatcher.ts", MIGRATION_SOURCE);
  const { findings } = inspectEnglishSource(
    "packages/services/src/session/tasksDatabase/migrations.ts",
    `// ${han}`,
  );
  assert.ok(findings.length > 0 && findings.every((finding) => /never edit/u.test(finding.fix)));
  const ordinary = inspectEnglishSource("packages/a.ts", `// ${han}`);
  assert.ok(ordinary.findings.every((finding) => finding.fix === undefined));
});

test("reviewed multilingual data is exact and cannot admit added interface prose", () => {
  const path = "tests/voice-word-timestamps-v153-row1188.test.ts";
  const source = readFileSync(new URL(path, new URL("../", import.meta.url)), "utf8");
  assert.equal(inspectEnglishSource(path, source).findings.length, 0);
  const extra = `\nconst label = "${String.fromCodePoint(0x4e16, 0x754c)}";`;
  assert.ok(inspectEnglishSource(path, source + extra).findings.length > 0);
});

test("a quoted model control token is protocol data, but prose around it is still checked", () => {
  const token = String.fromCodePoint(0xff5c);
  const comma = String.fromCodePoint(0xff0c);
  const quoted = `Text spelling a control token (for example <|im_end|> or <${token}User${token}>) stays ordinary tokens.`;
  assert.equal(inspectEnglishSource("docs/guide.md", quoted).findings.length, 0, "the quoted token is not prose");
  const prose = `Prose${comma}continued beside <${token}User${token}>`;
  assert.ok(
    inspectEnglishSource("docs/guide.md", prose).findings.some((finding) => finding.reason === "Untranslated CJK punctuation"),
    "full-width prose punctuation is still rejected",
  );
});

test("untracked local receipts are counted separately while tracked receipts and untracked source fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-english-receipts-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const receiptDir = join(root, "docs/parity-workstreams/receipts/sample");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, "local-scratch.json"), `{"note":"${han}"}\n`);
    const beforeTrack = auditEnglishRepository(root);
    assert.equal(beforeTrack.skippedUntrackedReceiptFiles, 1);
    assert.deepEqual(beforeTrack.findings, []);

    writeFileSync(join(root, "docs/untracked-guide.md"), `Prose ${han}\n`);
    const withUntrackedDoc = auditEnglishRepository(root);
    assert.ok(
      withUntrackedDoc.findings.some((f) => f.path === "docs/untracked-guide.md"),
      "untracked files outside receipts still fail closed",
    );

    execFileSync("git", ["add", "docs/parity-workstreams/receipts/sample/local-scratch.json"], { cwd: root });
    const afterTrack = auditEnglishRepository(root);
    assert.equal(afterTrack.skippedUntrackedReceiptFiles, 0);
    assert.ok(
      afterTrack.findings.some((f) => f.path === "docs/parity-workstreams/receipts/sample/local-scratch.json"),
      "tracking a receipt immediately subjects it to the English guard",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
