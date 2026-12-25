// Retired user-facing feature names (specs/appshots.md, specs/agent-manager.md): the window capture
// shortcut, the Agents page and the computer controller are described plainly. Internal identifiers
// (`appshot…`, `agentManager`, `agent-manager`, file names, test ids, setting keys) stay unchanged,
// so this scan matches only the retired display spellings in the text a user reads.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import ts from "typescript";
import { test } from "node:test";

const repoRoot = new URL("../", import.meta.url);

/** Where users read Orvlet's words: locale modules, menus, bundled help, specs, README, website. */
const USER_TEXT = [
  "packages/ui/src",
  "packages/shared/src/appshots.ts",
  "packages/shared/src/desktopMenu.ts",
  "apps/orvlet-cli/packages/orvlet-guide-plugin/skills/orvlet-guide/docs",
  "apps/orvlet-mac/Sources",
  "specs",
  "README.md",
  "DESIGN.md",
  "docs/orvlet-capabilities.md",
  "docs/status.md",
  "docs/roadmap.md",
  "website/src",
];

// Keep stable ids such as "settings.appshots.title", event names and source links out of the copy scan.
const RETIRED_COPY = /(?<![\w.:/-])(?:appshots?|agent\s+manager|peekaboo)(?![\w/-]|\.[\w])/iu;

function proseLines(file, lines) {
  return lines.flatMap((line, index) => {
    const words = file.endsWith(".md") ? line.replace(/`[^`]*`/gu, "") : line;
    return RETIRED_COPY.test(words) ? [index] : [];
  });
}

test("case variants are caught in website and help prose without flagging inline identifiers", () => {
  assert.deepEqual(proseLines("help.md", ["internal `appshot`", "Use appshots", "Open AGENT MANAGER"]), [1, 2]);
  assert.deepEqual(proseLines("page.html", ["<p>PeekABoo</p>", 'id="agent-manager"']), [0]);
});

function copyLines(file, source) {
  if (!RETIRED_COPY.test(source)) return [];
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = new Set();
  function visit(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const parent = node.parent;
      const field = ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent) ? parent.name.getText() : "";
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || parent.name === node ||
          /^(?:logScope|testId(?:Prefix)?|data-testid|dedupeKey|id)$/u.test(field)) return;
      if (node.text.startsWith("[appshots]") && ts.isCallExpression(parent) &&
          parent.expression.getText().startsWith("logger.")) return;
      if (RETIRED_COPY.test(node.text)) found.add(parsed.getLineAndCharacterOfPosition(node.getStart()).line);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return [...found];
}

test("the retired copy scan reads JSX and labels while preserving identifiers and comments", () => {
  const fixture = [
    "// Agent Manager",
    'const text = { "settings.appshots.title": "Window capture", dedupeKey: "appshot" };',
    'const component = <span data-testid="settings-appshots" aria-label="Open appshot">agent manager</span>;',
    'const sharedLabel = "Peekaboo";',
    'const tool = "settings.appshots.title";',
    'const control = <span>Use APPSHOTS</span>;',
  ];
  assert.deepEqual(copyLines("fixture.tsx", fixture.join("\n")), [2, 3, 5]);
});

test("retired feature names do not return to user-facing text", async () => {
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-z", "--", ...USER_TEXT], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  const files = stdout.split("\0").filter((file) => file &&
    (!file.startsWith("packages/ui/src/") || (/\.[jt]sx?$/u.test(file) && !/\.test\.|\/__tests__\//u.test(file))));
  assert.ok(files.length > 0, "the scan found files to read");
  const hits = [];
  for (const file of files) {
    const source = await readFile(new URL(file, repoRoot), "utf8");
    const lines = source.split("\n");
    const indexes = /\.[jt]sx?$/u.test(file)
      ? copyLines(file, source)
      : proseLines(file, lines);
    for (const index of indexes) hits.push(`${file}:${index + 1}: ${lines[index].trim().slice(0, 160)}`);
  }
  assert.deepEqual(hits, [], `Use "Window capture" and "Agents", and describe the computer controller plainly:\n${hits.join("\n")}`);
});
