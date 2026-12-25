// Run with: pnpm exec tsx --test tests/orvlet-guide-skill-row1682.test.ts
// specs/orvlet-guide-skill.md (row 1682): the bundled Orvlet guide skill and its generated docs.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createNodeSkillAdapter } from "../apps/orvlet-cli/packages/adapters/src/skills/index.ts";
// @ts-expect-error -- plain ESM build script without type declarations
import { buildSettingsReference, MAX_REFERENCE_PART_BYTES, sanitizeCapabilitiesDoc, splitReference } from "../scripts/build-orvlet-help-docs.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SKILL_DIR = join(ROOT, "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills", "orvlet-guide");
const DOCS = join(SKILL_DIR, "docs");
/** The checked-in reference parts in order: settings-reference.md, settings-reference-2.md, … */
const partNames = () =>
  readdirSync(DOCS)
    .filter((name) => /^settings-reference(?:-\d+)?\.md$/u.test(name))
    .sort((a, b) => Number(/-(\d+)\.md$/u.exec(a)?.[1] ?? 1) - Number(/-(\d+)\.md$/u.exec(b)?.[1] ?? 1));
const referenceText = () => partNames().map((name) => readFileSync(join(DOCS, name), "utf8")).join("\n");

// Freshness against later spec edits is the release step's `--check` (specs/orvlet-guide-skill.md);
// this test does not fail other changes for touching a spec.
test("the generated reference is deterministic", () => {
  const first = buildSettingsReference() as string;
  assert.equal(buildSettingsReference(), first);
  assert.ok(first.length > 100_000);
  for (const name of readdirSync(DOCS)) {
    const content = readFileSync(join(DOCS, name), "utf8");
    assert.equal(/orvlet-parity-ledger|docs\/parity-|parity-workstreams/iu.test(content), false, name);
  }
  const capabilities = readFileSync(join(SKILL_DIR, "docs", "capabilities.md"), "utf8");
  assert.equal(capabilities.startsWith("# What Orvlet can do"), true);
  const sanitized = sanitizeCapabilitiesDoc(
    "A complete capability reference for Orvlet. It is generated from the parity ledger (v493, 2026-10-19).\nGenerated from `docs/orvlet-parity-ledger.html` v493 on 2026-10-19.\n",
  ) as string;
  assert.equal(/orvlet-parity-ledger|docs\/parity-|parity-workstreams|parity ledger/iu.test(sanitized), false);
  assert.match(sanitized, /Snapshot generated on 2026-10-19\./u);
});

test("the compaction threshold entry carries its Settings path and its source", () => {
  const text = referenceText();
  const at = text.indexOf("Source: specs/model-context-compaction.md § User-selected automatic compaction threshold");
  assert.ok(at > 0, "the section is in the reference");
  const entry = text.slice(at, text.indexOf("\n## ", at));
  assert.match(entry, /Settings → Agent behavior → \*\*Automatic compaction\*\*/u);
  // Every entry has a source line.
  const headings = text.match(/^## /gmu)?.length ?? 0;
  const sources = text.match(/^Source: specs\/[^\n]+\.md § /gmu)?.length ?? 0;
  assert.equal(sources, headings);
  assert.ok(!text.includes("```"), "code blocks are left out");
});

test("the skill is a valid bundled skill that stays offline and read-only", async () => {
  const adapter = createNodeSkillAdapter({});
  const outcome = await adapter.discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: join(SKILL_DIR, ".."), scope: "system", source: "bundled", priority: 0 }],
  });
  const skill = outcome.skills.find((entry) => entry.name === "orvlet-guide");
  assert.ok(skill, JSON.stringify(outcome.diagnostics.filter((d) => d.path?.includes("orvlet-guide"))));
  assert.equal(
    outcome.diagnostics.filter((diagnostic) => diagnostic.path?.includes("orvlet-guide/")).length,
    0,
  );
  const body = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  assert.match(body, /do not use WebSearch or\s+WebFetch/u);
  assert.match(body, /docs\/index\.md/u, "the skill reads the small index first");
  assert.match(body, /don't cover that/u);
  assert.match(body, /Source:/u);
  assert.ok(existsSync(join(SKILL_DIR, "docs", "settings-reference.md")));
});

test("the index points at every entry's heading line in its part", () => {
  const parts = new Map(partNames().map((name) => [name, readFileSync(join(DOCS, name), "utf8").split("\n")]));
  const index = readFileSync(join(DOCS, "index.md"), "utf8");
  const expected = [...parts].flatMap(([name, lines]) => [
    `## ${name}`,
    ...lines.flatMap((line, i) => line.startsWith("## ") ? [`${i + 1}: ${line.slice(3)}`] : []),
  ]);
  const entries = index.split("\n").filter((line) => /^(?:## |\d+: )/u.test(line));
  assert.deepEqual(entries, expected);
  assert.match(index, /^\d+: Model context compaction budget — User-selected automatic compaction threshold$/mu);
  assert.ok(index.length < 100_000, "the index stays small enough to read at once");
});

test("every bundled doc fits the plugin content review's per-file limit", () => {
  // AUDIT_LIMITS.fileBytes (256 KiB): a larger file leaves a reviewed builtin restore incomplete.
  for (const name of readdirSync(DOCS)) {
    assert.ok(readFileSync(join(DOCS, name)).length <= 256 * 1024, name);
  }
  const parts = splitReference(buildSettingsReference()) as { name: string; text: string }[];
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Buffer.byteLength(part.text, "utf8") <= MAX_REFERENCE_PART_BYTES, part.name);
  // Splitting keeps every entry exactly once, in order.
  const titles = (text: string) => text.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(parts.flatMap((part) => titles(part.text)), titles(buildSettingsReference()));
});

test("the bundled guide covers unavailable engines and offline checks without truncating either", () => {
  const guide = partNames().map(name => readFileSync(join(DOCS, name), "utf8")).join("\n");
  assert.match(guide, /\*\*Check now\*\* explains why an engine is unavailable/u);
  assert.match(guide, /disabled, unsupported or absent, skip the automatic check/u);
  assert.match(guide, /Offline mode refuses the check with the existing offline message/u);
});
