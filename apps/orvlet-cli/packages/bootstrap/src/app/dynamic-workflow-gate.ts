import { join } from "node:path";
import type { SkillRoot } from "@orvlet/contracts";

/**
 * Dynamic workflow gray gate: the App's two layers of wiring are reduced.
 * The tool-core reduction is in registerBuiltInTools; the `/` catalog reduction is in orvlet-protocol/slash-commands.ts;
 * here we only place the bootstrap-side constants/path guidance needed by both "command start" and "skill discovery".
 */

/**
 * Command names refused while dynamic workflows are disabled. All come from the bundled orvlet-guide
 * plugin: `/workflow`, and `/teamwork` and `/research`, which are workflows too
 * (specs/multi-agent-commands.md).
 */
export const DYNAMIC_WORKFLOW_GATED_COMMAND_NAMES: readonly string[] = ["workflow", "teamwork", "research"];

/** Directory of the workflow authoring skill in the orvlet-guide plugin (`skills/<dir>/SKILL.md`). */
const DYNAMIC_WORKFLOW_SKILL_DIRECTORY_NAME = "dynamic-workflows";

/**
 * Skills of the orvlet-guide plugin that only write workflows. Matched only in that plugin's roots,
 * so another plugin's skill with the same directory name is never hidden.
 */
const GUIDE_WORKFLOW_SKILL_DIRECTORY_NAMES = ["teamwork", "deep-research"] as const;
const GUIDE_PLUGIN_ID_PREFIX = "orvlet-guide@";

const SKILL_MANIFEST_FILE_NAME = "SKILL.md";

/**
 * While dynamic workflows are disabled, the workflow skill's SKILL.md path is removed from skill
 * discovery (specs/dynamic-workflows.md, "Availability").
 *
 * Paths rather than root filtering: `NodeSkillAdapter` offers only `disabledPaths` as a removal
 * mechanism (`config.json`'s `skill.<path>.enable=false` uses it too), and removing a whole plugin
 * skill root would also hide unrelated skills that share it.
 *
 * Not matched by plugin id: the `<name>@<marketplace>` form depends on the install source. A path
 * derived for a root without this skill simply matches nothing.
 */
export function collectDynamicWorkflowDisabledSkillPaths(
  pluginSkillRoots: readonly SkillRoot[],
): string[] {
  return pluginSkillRoots.flatMap((root) => [
    join(root.path, DYNAMIC_WORKFLOW_SKILL_DIRECTORY_NAME, SKILL_MANIFEST_FILE_NAME),
    ...(root.pluginId?.startsWith(GUIDE_PLUGIN_ID_PREFIX)
      ? GUIDE_WORKFLOW_SKILL_DIRECTORY_NAMES.map((name) => join(root.path, name, SKILL_MANIFEST_FILE_NAME))
      : []),
  ]);
}
