// Run with: pnpm exec tsx --test tests/multi-agent-commands.test.ts
// specs/multi-agent-commands.md "Discovery": the Host's skill list hides the /teamwork and /research
// skills with the workflow skill while workflows are disabled, only for the bundled guide plugin.
import assert from "node:assert/strict";
import test from "node:test";
import { isDynamicWorkflowPluginSkill } from "../packages/services/src/skills/skillsService.ts";

const skill = (path: string, plugin?: string) => ({
  path,
  ...(plugin ? { pluginId: plugin, pluginName: plugin.split("@")[0] } : {}),
});

test("the guide plugin's teamwork and deep-research skills follow the workflow gate", () => {
  const guide = "orvlet-guide@orvlet-plugins-official";
  assert.equal(isDynamicWorkflowPluginSkill(skill("/cache/orvlet-guide/0.3.0/skills/teamwork/SKILL.md", guide)), true);
  assert.equal(isDynamicWorkflowPluginSkill(skill("/cache/orvlet-guide/0.3.0/skills/deep-research/SKILL.md", guide)), true);
  // Another plugin's skill, or the user's own, with the same directory name stays.
  assert.equal(isDynamicWorkflowPluginSkill(skill("/cache/other/skills/deep-research/SKILL.md", "other@market")), false);
  assert.equal(isDynamicWorkflowPluginSkill(skill("/home/u/.orvlet/skills/teamwork/SKILL.md")), false);
});
