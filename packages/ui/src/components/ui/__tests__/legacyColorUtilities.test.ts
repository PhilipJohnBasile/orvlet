// Run with: pnpm exec tsx --test packages/ui/src/components/ui/__tests__/legacyColorUtilities.test.ts
// Ratchet for the shadcn-era colour utilities (DESIGN.md "Legacy colour aliases"). `text-muted-foreground`,
// `bg-muted`, `border-outline` and their siblings only resolve through interim aliases in styles.css. No file may
// gain a use; when you convert uses, lower that file's count in legacyColorUtilities.baseline.json.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_SRC = path.resolve(HERE, "../../..");
const BASELINE_PATH = path.join(HERE, "legacyColorUtilities.baseline.json");

const PREFIXES = ["text", "bg", "border", "fill", "stroke", "ring", "divide", "from", "via", "to"];
const LEGACY_NAMES = ["muted", "muted-foreground", "outline"];
const LEGACY_PATTERN = new RegExp(
  `(?<![\\w-])(?:${PREFIXES.join("|")})-(?:${LEGACY_NAMES.join("|")})(?![\\w-])`,
  "g",
);

function countLegacyColorUtilities(source: string): number {
  return source.match(LEGACY_PATTERN)?.length ?? 0;
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.relative(UI_SRC, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

test("the scanner recognises legacy colour utilities and ignores the real tokens", () => {
  const legacy = ["text-muted", "-foreground"].join("");
  assert.equal(countLegacyColorUtilities(`<p className="text-ui-sm ${legacy}">`), 1);
  assert.equal(countLegacyColorUtilities(`"hover:${["bg", "muted"].join("-")}/40 ${["border", "outline"].join("-")}/60"`), 2);
  assert.equal(countLegacyColorUtilities(`"[&>svg]:${legacy}"`), 1);
  assert.equal(
    countLegacyColorUtilities(
      '"text-foreground-subtle bg-surface border-border text-on-surface-muted variant-ghost-muted markdown-outline"',
    ),
    0,
  );
});

test("no file in packages/ui/src gains a legacy colour utility", async () => {
  const baseline = JSON.parse(await readFile(BASELINE_PATH, "utf8")) as Record<string, number>;
  const grown: string[] = [];
  for (const file of await listSourceFiles(UI_SRC)) {
    const count = countLegacyColorUtilities(await readFile(path.join(UI_SRC, file), "utf8"));
    const allowed = baseline[file] ?? 0;
    if (count > allowed) grown.push(`${file}: ${count} (baseline ${allowed})`);
  }
  assert.deepEqual(
    grown,
    [],
    "Use text-foreground-subtle, bg-surface or border-border instead of the legacy muted/outline utilities.",
  );
});
