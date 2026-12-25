// Row 3438: choosing an authored skill in the composer's $ picker sends a link to its SKILL.md, so a model
// on the Compact prompt profile (which offers no Skill tool, specs/provider-neutral-models.md) can load the
// selected skill with Read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSkillMentionMarkdown } from "../src/mentions/mentionMarkdown.js";
import { mapSkillsToMentionItemsForTest } from "../src/mentions/providers/skillsMentionProvider.js";

test("a selected skill's mention carries its SKILL.md path for personal and project scopes", () => {
  assert.equal(
    buildSkillMentionMarkdown("meeting-actions", "/home/fixture/.orvlet/skills/meeting-actions/SKILL.md"),
    "[$meeting-actions](/home/fixture/.orvlet/skills/meeting-actions/SKILL.md)",
  );
  assert.equal(
    buildSkillMentionMarkdown("meeting-actions", "/work/project/.orvlet/skills/meeting-actions/SKILL.md"),
    "[$meeting-actions](/work/project/.orvlet/skills/meeting-actions/SKILL.md)",
  );
  assert.equal(buildSkillMentionMarkdown("meeting-actions"), "$meeting-actions", "no path, no link");
});

test("the $ picker item for an authored skill inserts the linked mention", () => {
  const [item] = mapSkillsToMentionItemsForTest(
    [{
      id: "meeting-actions",
      name: "meeting-actions",
      description: "Turn meeting notes into an action table",
      path: "/work/project/.orvlet/skills/meeting-actions/SKILL.md",
      scope: "project",
    }] as never,
    "en",
  );
  assert.equal(item?.markdown, "[$meeting-actions](/work/project/.orvlet/skills/meeting-actions/SKILL.md)");
});
