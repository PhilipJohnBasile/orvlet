// Run with: pnpm exec tsx --test packages/services/test/outputStylesShared.test.ts
// Output styles and always-instructions helpers (specs/personalization.md): built-ins, custom style
// files, resolving a selection, the bounded per-task selections, and the every-turn reminder text.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_OUTPUT_STYLES,
  OUTPUT_STYLE_PROMPT_MAX_CHARS,
  OUTPUT_STYLE_SELECTIONS_MAX_TASKS,
  outputStyleIdFromFileName,
  outputStylePromptConfig,
  parseOutputStyleFile,
  resolveOutputStyle,
  withOutputStyleSelection,
} from "@orvlet/shared/output-styles";
import {
  ALWAYS_INSTRUCTIONS_MAX_CHARS,
  composeAlwaysInstructionsReminder,
  normalizeAlwaysInstructionsText,
} from "@orvlet/shared/always-instructions";

test("built-in styles: Default adds nothing, the others have text", () => {
  assert.deepEqual(
    BUILT_IN_OUTPUT_STYLES.map((style) => style.id),
    ["default", "concise", "explanatory", "learning", "study"],
  );
  assert.equal(outputStylePromptConfig(BUILT_IN_OUTPUT_STYLES[0]!), undefined);
  for (const style of BUILT_IN_OUTPUT_STYLES.slice(1)) {
    assert.ok(style.prompt.length > 100, style.id);
    assert.deepEqual(Object.keys(outputStylePromptConfig(style) ?? {}), ["id", "name", "prompt"]);
  }
  assert.match(resolveOutputStyle("learning", []).prompt, /TODO\(human\)/u);
});

test("custom style files: front matter, id rules, size and empty text", () => {
  const parsed = parseOutputStyleFile(
    "code-review.md",
    "---\nname: Code review\ndescription: \"Reviews like a senior engineer\"\n---\nPoint out risks first.\n",
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.style, {
    id: "code-review",
    name: "Code review",
    description: "Reviews like a senior engineer",
    prompt: "Point out risks first.",
    source: "user",
  });
  const plain = parseOutputStyleFile("terse.md", "Answer in one line.");
  assert.ok(plain.ok && plain.style.name === "terse");
  assert.equal(outputStyleIdFromFileName("Bad Name.md"), undefined);
  assert.equal(outputStyleIdFromFileName("notes.txt"), undefined);
  assert.equal(parseOutputStyleFile("Bad Name.md", "x").ok, false);
  assert.equal(parseOutputStyleFile("concise.md", "x").ok, false);
  assert.equal(parseOutputStyleFile("empty.md", "---\nname: Empty\n---\n  \n").ok, false);
  assert.equal(parseOutputStyleFile("long.md", "x".repeat(OUTPUT_STYLE_PROMPT_MAX_CHARS + 1)).ok, false);
});

test("resolving: custom styles are found, unknown ids read as Default", () => {
  const custom = parseOutputStyleFile("terse.md", "One line.");
  assert.ok(custom.ok);
  assert.equal(resolveOutputStyle("terse", [custom.style]).prompt, "One line.");
  assert.equal(resolveOutputStyle("missing", [custom.style]).id, "default");
  assert.equal(resolveOutputStyle(undefined, []).id, "default");
});

test("per-task selections are bounded, oldest first", () => {
  let file = { version: 1 as const, tasks: {} as Record<string, string> };
  for (let index = 0; index < OUTPUT_STYLE_SELECTIONS_MAX_TASKS + 5; index++) {
    file = withOutputStyleSelection(file, `task-${index}`, "concise");
  }
  assert.equal(Object.keys(file.tasks).length, OUTPUT_STYLE_SELECTIONS_MAX_TASKS);
  assert.equal(file.tasks["task-0"], undefined);
  file = withOutputStyleSelection(file, "task-6", undefined);
  assert.equal(file.tasks["task-6"], undefined);
  file = withOutputStyleSelection(file, "task-7", "learning");
  assert.equal(Object.keys(file.tasks).at(-1), "task-7");
});

test("always instructions: composition, empty and cap", () => {
  assert.equal(composeAlwaysInstructionsReminder({}), undefined);
  assert.equal(composeAlwaysInstructionsReminder({ user: "  \n ", project: "" }), undefined);
  const both = composeAlwaysInstructionsReminder({ user: "Use British spelling.", project: "Run pnpm, never npm." });
  assert.match(both ?? "", /^These instructions apply to every turn of this task\./u);
  assert.match(both ?? "", /Your instructions:\nUse British spelling\./u);
  assert.match(both ?? "", /This project's instructions:\nRun pnpm, never npm\.$/u);
  const onlyProject = composeAlwaysInstructionsReminder({ project: "Project rule." });
  assert.doesNotMatch(onlyProject ?? "", /Your instructions/u);
  const long = normalizeAlwaysInstructionsText(`${"line of text\n".repeat(1_000)}`);
  assert.ok(long && long.length <= ALWAYS_INSTRUCTIONS_MAX_CHARS);
  assert.match(long ?? "", /\n\[truncated\]$/u);
});
