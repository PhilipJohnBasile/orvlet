// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/typographyScale.row3490.test.ts
// Row 3490 (semantic typography): DESIGN.md mandates the `text-ui-*` scale for application
// interface typography. This guard scans packages/ui/src for banned Tailwind named text
// utilities and fixed-unit arbitrary font sizes. Relative `em`/`%` sizes are allowed: they
// scale with the parent font-size setting instead of fixing a UI size.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const SRC_ROOT = new URL("../src", import.meta.url).pathname;

const BANNED_NAMED = /\btext-(?:xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)\b/u;
const BANNED_FIXED_ARBITRARY = /text-\[\d+(?:\.\d+)?(?:px|pt|rem)\]/u;

async function collectTsxFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsxFiles(path)));
    } else if (entry.name.endsWith(".tsx")) {
      files.push(path);
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source
    .replaceAll(/\{\/\*[\s\S]*?\*\/\}/gu, "")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/\/\/[^\n]*/gu, "");
}

test("row 3490: no banned Tailwind text utilities or fixed-unit arbitrary font sizes in UI source", async () => {
  const files = await collectTsxFiles(SRC_ROOT);
  assert.ok(files.length > 100, "scan covers the UI source tree");
  const offenders: string[] = [];
  for (const file of files) {
    const source = stripComments(await readFile(file, "utf8"));
    for (const [index, line] of source.split("\n").entries()) {
      if (BANNED_NAMED.test(line) || BANNED_FIXED_ARBITRARY.test(line)) {
        offenders.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], "use text-ui-* tokens instead of banned text utilities");
});

test("row 3490: onboarding welcome title uses the text-ui-xl scale token", async () => {
  const source = await readFile(join(SRC_ROOT, "onboarding/OnboardingWelcomeView.tsx"), "utf8");
  assert.match(source, /text-ui-xl font-bold text-foreground/u);
  assert.doesNotMatch(stripComments(source), BANNED_NAMED);
});
