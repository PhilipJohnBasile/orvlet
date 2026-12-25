// Herd agent detection (specs/herd.md, "Status"): the port of herdr's detection engine. The region
// and rule-semantics cases are herdr's own (src/detect/manifest/tests.rs, Apache-2.0).
import assert from "node:assert/strict";
import test from "node:test";
import {
  compileManifest,
  detectAgentState,
  detectionRegion,
  identifyAgent,
  translateRustRegex,
  type AgentManifest,
} from "../packages/services/src/herd/domain/agentDetection.ts";
import { BUNDLED_AGENT_MANIFESTS } from "../packages/services/src/herd/domain/bundledManifests.generated.ts";

test("regions extract the same text as herdr", () => {
  const cases: Array<[string, string, string]> = [
    ["old\n\nnew\n", "bottom_lines(2)", "\nnew\n"],
    ["before\n› input\nafter\n", "after_last_prompt_marker", "after\n"],
    ["before\n› input\nafter\n", "before_current_prompt_marker", "before\n"],
    ["before\n› input\nafter\n", "whole_recent_without_current_prompt_marker", ""],
    ["no marker\n", "whole_recent_without_current_prompt_marker", "no marker\n"],
    ["• old\n■ latest\n› input\n", "current_prompt_block_marker", "■ latest"],
    ["• old\n■ latest\n› input\n", "after_current_prompt_block_marker", "■ latest\n› input\n"],
    ["› old\n• new\n", "current_prompt_block_marker", ""],
    ["above\n\n───\nbody\n───\nfooter\n", "above_prompt_box", "above\n\n"],
    ["above\n\n───\nbody\n───\nfooter\n", "last_non_empty_above_prompt_box", "above"],
    ["above\n───\nbody\n───\nfooter\n", "prompt_box_body", "body\n"],
    ["above\n───\nbody\n───\nfooter\n", "after_last_horizontal_rule", "footer\n"],
  ];
  for (const [screen, spec, expected] of cases) {
    assert.equal(detectionRegion({ screen }, spec), expected, spec);
  }
  assert.equal(detectionRegion({ screen: "a\n\nb\nc\n" }, "bottom_non_empty_lines(2)"), "b\nc\n");
  assert.equal(detectionRegion({ screen: "\na\nb\nc" }, "top_non_empty_lines(2)"), "\na\nb\n");
  assert.equal(detectionRegion({ screen: "x", oscTitle: "⠋ Claude" }, "osc_title"), "⠋ Claude");
});

test("rules apply gates, priority and line regex like herdr", () => {
  const manifest: AgentManifest = {
    id: "codex",
    rules: [
      { id: "low_contains", state: "idle", priority: 1, contains: ["match"] },
      {
        id: "high_nested_gates",
        state: "working",
        priority: 10,
        contains: ["match"],
        all: [{ any: [{ regex: ["w[io]n"] }, { contains: ["fallback"] }] }],
        not: [{ contains: ["blocked"] }],
      },
      { id: "line_regex", state: "blocked", priority: 20, line_regex: ["^exact line$"] },
    ],
  };
  const compiled = [compileManifest(manifest)];
  const high = detectAgentState(compiled, "codex", { screen: "match win" });
  assert.deepEqual([high.state, high.ruleId], ["working", "high_nested_gates"]);
  const notGate = detectAgentState(compiled, "codex", { screen: "match win blocked" });
  assert.deepEqual([notGate.state, notGate.ruleId], ["idle", "low_contains"]);
  const line = detectAgentState(compiled, "codex", { screen: "before\nexact line\nafter" });
  assert.deepEqual([line.state, line.ruleId], ["blocked", "line_regex"]);
  assert.equal(detectAgentState(compiled, "codex", { screen: "nothing" }).state, "idle", "known agent, no match");
  assert.equal(detectAgentState(compiled, "unknown-agent", { screen: "match" }).state, "unknown");
});

test("process names map to agents, and shells are not agents", () => {
  assert.equal(identifyAgent("claude"), "claude");
  assert.equal(identifyAgent("/usr/local/bin/cursor-agent"), "cursor");
  assert.equal(identifyAgent("muse-bin-0.1.0-R708.1"), "muse");
  assert.equal(identifyAgent("muse-binary"), null);
  assert.equal(identifyAgent("bash"), null);
  assert.equal(identifyAgent("zsh"), null);
});

test("Rust regex syntax translates, and untranslatable patterns are refused", () => {
  assert.ok(translateRustRegex("^[\\x{2800}-\\x{28FF}] ")?.test("⠉ Working"));
  assert.ok(translateRustRegex("(?i)esc to close\\s*$")?.test("ESC TO CLOSE"));
  assert.ok(translateRustRegex("(?m)^b$")?.test("a\nb\nc"));
  assert.equal(translateRustRegex("[[:space:]]+"), null);
  assert.equal(translateRustRegex("a(?i)b"), null);
});

test("every bundled herdr manifest compiles, and Claude Code's working and idle screens classify", () => {
  const compiled = BUNDLED_AGENT_MANIFESTS.map(compileManifest);
  assert.equal(compiled.length, 22);
  assert.deepEqual(compiled.flatMap((manifest) => manifest.skippedRules), []);
  const working = detectAgentState(compiled, "claude", {
    screen: "> fix the bug\n\n✻ Thinking… (12s · esc to interrupt)\n",
    oscTitle: "⠐ Claude Code",
  });
  assert.equal(working.state, "working");
  const titleOnly = detectAgentState(compiled, "claude-code", { screen: "", oscTitle: "◐ Claude Code" });
  assert.equal(titleOnly.state, "working", "alias and half-circle spinner title");
});
