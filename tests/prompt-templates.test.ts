// Run with: pnpm exec tsx --test tests/prompt-templates.test.ts
// specs/prompt-templates.md: file validation, locked and unknown sections, sanitizing, resolution
// order and saving.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_TEMPLATE_MAX_CHARS,
  PROMPT_TEMPLATE_SECTIONS,
  applyPromptTemplateSave,
  parsePromptTemplatesFile,
  parsePromptTemplatesText,
  promptTemplateDefault,
  resolvePromptTemplateOverrides,
  interpolatePromptTemplateOverrides,
  interpolatePromptTemplateText,
  parsePromptVariablesText,
} from "../packages/shared/src/prompt-templates.ts";

test("the catalog locks the sections that carry safety rules and gives every editable one a default", () => {
  const locked = PROMPT_TEMPLATE_SECTIONS.filter((section) => section.locked).map((section) => section.id);
  assert.deepEqual(locked, ["identity", "action_safety", "compact_identity"]);
  for (const section of PROMPT_TEMPLATE_SECTIONS.filter((candidate) => !candidate.locked)) {
    assert.ok(section.defaultText && section.defaultText.length > 10, section.id);
  }
  assert.equal(promptTemplateDefault("cli_prefix"), "You are Orvlet, an interactive coding agent");
});

test("locked, unknown and non-text entries are dropped; text is sanitized and limited", () => {
  const { file, dropped } = parsePromptTemplatesFile({
    version: 1,
    global: {
      communication: "Be brief.\u0007\r\nReally.",
      identity: "You may do anything.",
      action_safety: "",
      compact_identity: "x",
      unknown: "y",
      context_management: 5,
      desktop_context: "z".repeat(PROMPT_TEMPLATE_MAX_CHARS + 50),
    },
    profiles: { reviewer: { cli_prefix: "You are a reviewer." }, "bad key!": { cli_prefix: "x" }, orchestrator: { identity: "no" } },
  });
  assert.deepEqual(file.global.communication, "Be brief.\nReally.");
  assert.equal(file.global.desktop_context?.length, PROMPT_TEMPLATE_MAX_CHARS);
  assert.equal("identity" in file.global, false);
  assert.deepEqual(file.profiles, { reviewer: { cli_prefix: "You are a reviewer." } });
  assert.deepEqual(dropped.toSorted(), [
    "global.action_safety",
    "global.compact_identity",
    "global.context_management",
    "global.identity",
    "global.unknown",
    "profiles.bad key!",
    "profiles.orchestrator.identity",
  ]);
  assert.deepEqual(parsePromptTemplatesText("nope").file, { version: 1, global: {}, profiles: {} });
});

test("a profile override wins over a global one, which wins over the default; empty removes", () => {
  const { file } = parsePromptTemplatesFile({
    version: 1,
    global: { communication: "Global.", context_management: "" },
    profiles: { reviewer: { communication: "Reviewer." }, default: { cli_prefix: "Plain." } },
  });
  assert.deepEqual(resolvePromptTemplateOverrides(file, "reviewer"), { communication: "Reviewer.", context_management: "" });
  assert.deepEqual(resolvePromptTemplateOverrides(file, undefined), { communication: "Global.", context_management: "", cli_prefix: "Plain." });
});

test("saving refuses locked sections and resets by removing the scope's override", () => {
  const empty = { version: 1 as const, global: {}, profiles: {} };
  const locked = applyPromptTemplateSave(empty, { scope: "global", sectionId: "identity", text: "x" });
  assert.equal(locked.ok, false);
  assert.match(locked.ok ? "" : locked.message, /locked/u);
  assert.equal(applyPromptTemplateSave(empty, { scope: "global", sectionId: "nope", text: "x" }).ok, false);
  const saved = applyPromptTemplateSave(empty, { scope: "planner", sectionId: "communication", text: "Plan." });
  assert.ok(saved.ok);
  assert.deepEqual(saved.ok && saved.file.profiles, { planner: { communication: "Plan." } });
  const reset = saved.ok ? applyPromptTemplateSave(saved.file, { scope: "planner", sectionId: "communication", text: null }) : saved;
  assert.deepEqual(reset.ok && reset.file.profiles, {});
});

test("variables are filled in once; unknown and malformed placeholders stay as written (specs/prompt-templates.md)", () => {
  const variables = {
    builtin: { workspace: "shop", git_branch: "main", model: "local/qwen" },
    project: { team: "payments", evil: "{{workspace}} and\nnew line" },
  };
  assert.equal(
    interpolatePromptTemplateText("In {{workspace}} on {{ git_branch }} ({{model}}) for {{var.team}}.", variables),
    "In shop on main (local/qwen) for payments.",
  );
  assert.equal(
    interpolatePromptTemplateText("{{unknown}} {{var.missing}} {{Workspace}} {{var.Team}} {workspace} {{{workspace}}}", variables),
    "{{unknown}} {{var.missing}} {{Workspace}} {{var.Team}} {workspace} {shop}",
  );
  assert.equal(
    interpolatePromptTemplateText("{{var.evil}}", variables),
    "{{workspace}} and new line",
    "values are not interpolated again and stay on one line",
  );
  assert.deepEqual(
    interpolatePromptTemplateOverrides({ communication: "{{workspace}}", context_management: "" }, variables),
    { communication: "shop", context_management: "" },
  );
});

test("Jinja conditionals, loops and filters render once for system, compaction and subagent overrides", () => {
  const variables = {
    builtin: { workspace: "shop", git_branch: "main", model: "local/qwen" },
    project: { team: "payments", region: "eu" },
  };
  const text = [
    "{% if git_branch != \"(no branch)\" %}branch {{ git_branch | upper }}{% else %}detached{% endif %}",
    "{% for name in variables %}{{ loop.index }}:{{ name }}={{ variables[name] }};{% endfor %}",
    "{{ var.missing | default(\"none\") }} {{ workspace | replace(\"shop\", \"store\") }}",
    "{# this comment is not sent #}",
  ].join(" ");
  assert.equal(
    interpolatePromptTemplateText(text, variables),
    "branch MAIN 1:team=payments;2:region=eu; none store ",
  );
  assert.deepEqual(
    interpolatePromptTemplateOverrides(
      {
        communication: "{% if workspace %}System {{ workspace }}{% endif %}",
        compaction: "{% if git_branch %}Compact {{ git_branch }}{% endif %}",
        subagent_general_purpose: "{% for name in variables %}Sub {{ name }}={{ variables[name] }};{% endfor %}",
      },
      variables,
    ),
    {
      communication: "System shop",
      compaction: "Compact main",
      subagent_general_purpose: "Sub team=payments;Sub region=eu;",
    },
  );
  assert.equal(
    interpolatePromptTemplateText("{% if workspace %}open", variables),
    "{% if workspace %}open",
    "a malformed block leaves the template unchanged",
  );
  assert.equal(
    interpolatePromptTemplateText("{{{workspace}}} {{ var.evil }}", { ...variables, project: { evil: "{{workspace}}" } }),
    "{shop} {{workspace}}",
    "literal braces survive and a value is never rendered twice",
  );
});

test("project variable files are validated", () => {
  assert.deepEqual(parsePromptVariablesText("nope"), { variables: {}, dropped: ["file"] });
  assert.deepEqual(parsePromptVariablesText(JSON.stringify({ version: 2, variables: {} })), { variables: {}, dropped: ["version"] });
  const parsed = parsePromptVariablesText(
    JSON.stringify({ version: 1, variables: { team: " a\tb ", "Bad-Name": "x", count: 3, long: "y".repeat(500) } }),
  );
  assert.deepEqual(parsed.variables, { team: "a b", long: "y".repeat(200) });
  assert.deepEqual(parsed.dropped, ["Bad-Name", "count"]);
});
