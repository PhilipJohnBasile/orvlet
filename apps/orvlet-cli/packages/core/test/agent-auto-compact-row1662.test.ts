// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/agent-auto-compact-row1662.test.ts
// Per-agent automatic compaction threshold (specs/agent-profiles.md, "Automatic compaction";
// ledger row 1662): frontmatter parsing, the policy's fixed-token threshold and how an agent's
// threshold replaces the global one for its runs only.
import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAgentAutoCompactThreshold,
  parseAgentAutoCompactThreshold,
} from "../../../../../packages/shared/src/auto-compact-preferences.ts";
import {
  parseSubagentMarkdown,
  serializeSubagentMarkdown,
} from "../../../../../packages/services/src/subagents/subagentMarkdown.ts";
import { applyAgentAutoCompactThreshold, getAutoCompactThreshold } from "../src/compact/policy.ts";
import { parseAgentProfileFromMarkdown } from "../src/subagent/profile.ts";

test("autoCompact accepts a percentage or a token count and nothing else", () => {
  assert.deepEqual(parseAgentAutoCompactThreshold("60%"), { kind: "percent", value: 60 });
  assert.deepEqual(parseAgentAutoCompactThreshold(" 100 % "), { kind: "percent", value: 100 });
  assert.deepEqual(parseAgentAutoCompactThreshold("40000"), { kind: "tokens", value: 40_000 });
  assert.deepEqual(parseAgentAutoCompactThreshold("40,000"), { kind: "tokens", value: 40_000 });
  assert.deepEqual(parseAgentAutoCompactThreshold(40_000), { kind: "tokens", value: 40_000 });
  for (const invalid of ["0%", "101%", "999", "12.5", "lots", "", -5, true, null, undefined]) {
    assert.equal(parseAgentAutoCompactThreshold(invalid), undefined, String(invalid));
  }
  for (const value of ["60%", "40000"]) {
    const parsed = parseAgentAutoCompactThreshold(value)!;
    assert.equal(formatAgentAutoCompactThreshold(parsed), value);
  }
});

test("an agent profile carries its threshold; an invalid one is ignored", () => {
  const parse = (value: string) =>
    parseAgentProfileFromMarkdown({
      content: `---\nname: reader\ndescription: Reads\nautoCompact: "${value}"\n---\nRead things.\n`,
      source: "user",
    }).profile;
  assert.deepEqual(parse("35%")?.autoCompact, { kind: "percent", value: 35 });
  assert.deepEqual(parse("20000")?.autoCompact, { kind: "tokens", value: 20_000 });
  assert.equal(parse("soon")?.autoCompact, undefined);
  const none = parseAgentProfileFromMarkdown({
    content: "---\nname: reader\ndescription: Reads\n---\nRead things.\n",
    source: "project",
  }).profile;
  assert.equal(none?.autoCompact, undefined);
});

test("a token threshold fixes the threshold, capped at the safe input budget", () => {
  const base = { contextWindow: 131_072 };
  const global = getAutoCompactThreshold(base);
  assert.equal(getAutoCompactThreshold({ ...base, thresholdTokensOverride: 5_000 }), 5_000);
  assert.equal(getAutoCompactThreshold({ ...base, thresholdTokensOverride: 10_000_000 }), global);
  // Tokens win over a percentage.
  assert.equal(getAutoCompactThreshold({ ...base, thresholdPercentOverride: 50, thresholdTokensOverride: 5_000 }), 5_000);
});

test("the agent's threshold replaces the global one; without one the global policy is unchanged", () => {
  const global = { enabled: true, thresholdPercentOverride: 80, strategy: "summarize" as const };
  assert.equal(applyAgentAutoCompactThreshold(global, undefined), global);
  assert.deepEqual(applyAgentAutoCompactThreshold(global, { kind: "percent", value: 40 }), {
    enabled: true,
    strategy: "summarize",
    thresholdPercentOverride: 40,
  });
  assert.deepEqual(applyAgentAutoCompactThreshold(global, { kind: "tokens", value: 8_000 }), {
    enabled: true,
    strategy: "summarize",
    thresholdTokensOverride: 8_000,
  });
  assert.deepEqual(applyAgentAutoCompactThreshold(undefined, { kind: "tokens", value: 8_000 }), {
    thresholdTokensOverride: 8_000,
  });
  // The parent's object is not changed.
  assert.equal(global.thresholdPercentOverride, 80);
});

test("the desktop agent editor's Markdown round-trips autoCompact", () => {
  const markdown = serializeSubagentMarkdown({
    name: "reader",
    description: "Reads",
    systemPrompt: "Read things.",
    autoCompact: { kind: "percent", value: 45 },
  });
  assert.match(markdown, /^autoCompact: "45%"$/mu);
  const parsed = parseSubagentMarkdown({ content: markdown, path: "/tmp/reader.md", scope: "user" } as never);
  assert.deepEqual((parsed as { agent?: { autoCompact?: unknown } }).agent?.autoCompact, { kind: "percent", value: 45 });
  const runtime = parseAgentProfileFromMarkdown({ content: markdown, source: "user" }).profile;
  assert.deepEqual(runtime?.autoCompact, { kind: "percent", value: 45 }, "the runtime reads what the editor wrote");
});

test("the context meter threshold follows the runtime's compaction settings", async () => {
  const { autoCompactThresholdTokensFor } = await import("../src/runtime/methods/compact-threshold.ts");
  const model = { properties: { contextWindow: 131_072 }, optionSpecs: { maxOutputTokens: { max: 8_192 } } } as never;
  const runtime = (compact: Record<string, unknown> | undefined) => ({ config: { compact } }) as never;
  // A subagent runtime carries its agent's token threshold.
  assert.equal(autoCompactThresholdTokensFor(runtime({ thresholdTokensOverride: 1_000 }), model), 1_000);
  const global = autoCompactThresholdTokensFor(runtime(undefined), model)!;
  assert.equal(global, getAutoCompactThreshold({ contextWindow: 131_072, maxOutputTokens: 8_192 }));
  assert.ok(autoCompactThresholdTokensFor(runtime({ thresholdPercentOverride: 45 }), model)! < global);
  assert.equal(autoCompactThresholdTokensFor(runtime({ enabled: false }), model), undefined, "off: no threshold");
  const unknownWindow = { properties: {}, optionSpecs: { maxOutputTokens: { max: 8_192 } } } as never;
  assert.equal(autoCompactThresholdTokensFor(runtime(undefined), unknownWindow), undefined);
});
