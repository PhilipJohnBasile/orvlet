// Run with: pnpm exec tsx --test packages/ui/src/components/ui/__tests__/cornerRadius.test.ts
// DESIGN.md "Shape exceptions and consistency": no bare `rounded` and no arbitrary `rounded-[...]` in the tool-call
// blocks or the open-task tab strip. The baseline is zero; keep it there.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UI_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BARE_OR_ARBITRARY_RADIUS = /(?<![\w-])rounded(?:(?![\w-])|-\[)/gu;

function countBareRadius(source: string): number {
  return source.match(BARE_OR_ARBITRARY_RADIUS)?.length ?? 0;
}

async function scopedFiles(): Promise<string[]> {
  const toolCallDir = path.join(UI_SRC, "ToolCallBlocks");
  const entries = await readdir(toolCallDir, { recursive: true, withFileTypes: true });
  const toolCallFiles = entries
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
  return [...toolCallFiles, path.join(UI_SRC, "app-shell/OpenTaskTabStrip.tsx")].sort();
}

test("the scanner flags bare and arbitrary radius utilities only", () => {
  assert.equal(countBareRadius('className="rounded border"'), 1);
  assert.equal(countBareRadius('className="hover:rounded px-1"'), 1);
  assert.equal(countBareRadius(`className="${["rounded", "[3px]"].join("-")}"`), 1);
  assert.equal(countBareRadius('className="rounded-md rounded-lg rounded-t-md rounded-full rounded-none"'), 0);
});

test("tool-call blocks and the tab strip use named radius steps", async () => {
  const offenders: string[] = [];
  for (const file of await scopedFiles()) {
    const count = countBareRadius(await readFile(file, "utf8"));
    if (count > 0) offenders.push(`${path.relative(UI_SRC, file)}: ${count}`);
  }
  assert.deepEqual(offenders, [], "Use rounded-md (or another named step) instead of bare rounded or rounded-[...].");
});
