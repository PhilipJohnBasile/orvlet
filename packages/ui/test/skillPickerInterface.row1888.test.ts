// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/skillPickerInterface.row1888.test.ts
// specs/skill-run-settings.md, "Skill metadata file" (row 1888): the skill picker shows the skill's
// display name, short description, symbol, brand colour and default prompt.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextMentionOptionContent } from "../src/mentions/components/ContextMentionOptionContent.js";
import { mapSkillsToMentionItemsForTest } from "../src/mentions/providers/skillsMentionProvider.js";
import { buildSkillSuggestions } from "../src/slashCommandHelpers.js";

const skills = [
  {
    id: "s1",
    name: "deploy",
    description: "SKILL.md description",
    path: "/skills/deploy/SKILL.md",
    scope: "user" as const,
    interface: {
      displayName: "Deploy helper",
      shortDescription: "Ship a release safely",
      icon: "🚀",
      brandColor: "#0a84ff",
      defaultPrompt: "Deploy the current branch to staging",
    },
  },
  { id: "s2", name: "plain", description: "A plain skill", path: "/skills/plain/SKILL.md", scope: "user" as const },
];

test("the mention picker shows the metadata file's values", () => {
  const [deploy, plain] = mapSkillsToMentionItemsForTest(skills);
  assert.equal(deploy?.value, "deploy", "the invocation name is unchanged");
  assert.equal(deploy?.displayLabel, "Deploy helper");
  assert.match(deploy?.description ?? "", /Ship a release safely/u);
  assert.match(deploy?.description ?? "", /Try: Deploy the current branch to staging/u);
  assert.doesNotMatch(deploy?.description ?? "", /SKILL\.md description/u);
  assert.equal(deploy?.data?.brandColor, "#0a84ff");
  assert.equal(plain?.displayLabel, undefined);
  const html = renderToStaticMarkup(createElement(ContextMentionOptionContent, { item: deploy!, workspacePath: "/w" }));
  assert.match(html, /Deploy helper/u);
  assert.match(html, /skill-picker-icon/u);
  assert.match(html, /background-color:#0a84ff/u);
  const plainHtml = renderToStaticMarkup(createElement(ContextMentionOptionContent, { item: plain!, workspacePath: "/w" }));
  assert.doesNotMatch(plainHtml, /skill-picker-color/u);
});

test("the slash picker carries the display name, colour and default prompt", () => {
  const [deploy, plain] = buildSkillSuggestions(skills);
  assert.equal(deploy?.label, "Deploy helper ($deploy)");
  assert.equal(deploy?.value, "deploy");
  assert.equal(deploy?.data?.defaultPrompt, "Deploy the current branch to staging");
  assert.equal(plain?.label, "$plain");
});

test("an icon file path is not rendered", () => {
  const [item] = mapSkillsToMentionItemsForTest([{ ...skills[0]!, interface: { icon: "assets/icon.png", displayName: "X" } }]);
  assert.equal(item?.data?.icon, undefined);
});
