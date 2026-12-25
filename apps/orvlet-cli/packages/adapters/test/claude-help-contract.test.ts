// Captured `claude --help` contract for the native Claude Code adapter.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const help = await readFile(new URL("./fixtures/claude-help-autocompact.txt", import.meta.url), "utf8");

test("Claude help documents the native autocompact option and token range", () => {
  assert.match(help, /--autocompact <auto\|tokens>/u);
  assert.match(help, /100k–1M tokens/u);
});
