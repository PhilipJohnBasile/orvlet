// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/multi-agent-commands.test.ts
// specs/multi-agent-commands.md: /teamwork and /research ship in the guide plugin, are gated with
// /workflow (refused names and hidden skills, only in the guide plugin's roots) and are listed right
// after /workflow.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { OrvletSlashCommand } from "@orvlet/shared";
import {
  collectDynamicWorkflowDisabledSkillPaths,
  DYNAMIC_WORKFLOW_GATED_COMMAND_NAMES,
} from "../src/app/dynamic-workflow-gate.ts";
import { OFFICIAL_PLUGIN_DEFINITIONS } from "../src/app/official-plugin-definitions.ts";
import { pinWorkflowAfterGoal } from "../src/orvlet-protocol/slash-commands.ts";
import { officialSeaPlugins } from "../../cli/scripts/sea-official-plugin-assets.mjs";

const cliRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const guideRoot = join(cliRoot, "packages/orvlet-guide-plugin");

test("the guide plugin ships /teamwork and /research with their skills as required seed assets", () => {
  const guide = OFFICIAL_PLUGIN_DEFINITIONS.find((definition) => definition.name === "orvlet-guide")!;
  const sea = officialSeaPlugins.find((definition: { name: string }) => definition.name === "orvlet-guide");
  for (const path of ["commands/teamwork.md", "commands/research.md", "skills/teamwork/SKILL.md", "skills/deep-research/SKILL.md"]) {
    assert.ok(guide.requiredSeedPaths?.includes(path), `bootstrap seed: ${path}`);
    assert.ok(sea.requiredSeedPaths.includes(path), `SEA seed: ${path}`);
  }
  assert.equal(guide.version, sea.version);
  const manifest = JSON.parse(readFileSync(join(guideRoot, ".orvlet-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.version, guide.version);
  const teamwork = readFileSync(join(guideRoot, "commands/teamwork.md"), "utf8");
  assert.match(teamwork, /^skills: teamwork, dynamic-workflows$/mu);
  assert.match(teamwork, /\$ARGUMENTS/u);
  assert.match(teamwork, /CreateWorkflow/u);
  const research = readFileSync(join(guideRoot, "commands/research.md"), "utf8");
  assert.match(research, /^skills: deep-research, dynamic-workflows$/mu);
  assert.match(research, /unverified/u);
  assert.match(readFileSync(join(guideRoot, "skills/teamwork/SKILL.md"), "utf8"), /^name: teamwork$/mu);
  assert.match(readFileSync(join(guideRoot, "skills/deep-research/SKILL.md"), "utf8"), /^name: deep-research$/mu);
});

test("disabled workflows refuse /teamwork and /research and hide their skills only in the guide plugin", () => {
  assert.deepEqual([...DYNAMIC_WORKFLOW_GATED_COMMAND_NAMES], ["workflow", "teamwork", "research"]);
  const paths = collectDynamicWorkflowDisabledSkillPaths([
    { path: "/cache/orvlet-guide/skills", scope: "user", source: "plugin", priority: 1, pluginId: "orvlet-guide@orvlet-plugins-official" } as never,
    { path: "/cache/other/skills", scope: "user", source: "plugin", priority: 1, pluginId: "other@somewhere" } as never,
  ]);
  assert.deepEqual(paths, [
    "/cache/orvlet-guide/skills/dynamic-workflows/SKILL.md",
    "/cache/orvlet-guide/skills/teamwork/SKILL.md",
    "/cache/orvlet-guide/skills/deep-research/SKILL.md",
    "/cache/other/skills/dynamic-workflows/SKILL.md",
  ]);
});

test("/workflow, /teamwork and /research follow /goal in that order", () => {
  const command = (name: string, source: OrvletSlashCommand["source"] = "custom"): OrvletSlashCommand => ({ name, description: name, inputHint: `/${name}`, source });
  const ordered = pinWorkflowAfterGoal([
    command("goal", "builtin"),
    command("compact", "builtin"),
    command("alpha"),
    command("research"),
    command("teamwork"),
    command("workflow"),
  ]);
  assert.deepEqual(ordered.map((entry) => entry.name), ["goal", "workflow", "teamwork", "research", "compact", "alpha"]);
  const withoutGoal = pinWorkflowAfterGoal([command("alpha"), command("teamwork")]);
  assert.deepEqual(withoutGoal.map((entry) => entry.name), ["alpha", "teamwork"]);
});

// specs/inline-visualization.md and specs/document-skills.md: the visualization and document skills
// are required seed assets of the guide plugin (bootstrap and SEA), and each names what it uses.
test("the guide plugin ships the visualization and document skills as required seed assets", () => {
  const guide = OFFICIAL_PLUGIN_DEFINITIONS.find((definition) => definition.name === "orvlet-guide")!;
  const sea = officialSeaPlugins.find((definition: { name: string }) => definition.name === "orvlet-guide");
  for (const name of ["data-visualization", "docx", "pptx", "xlsx", "pdf", "latex"]) {
    const path = `skills/${name}/SKILL.md`;
    assert.ok(guide.requiredSeedPaths?.includes(path), `bootstrap seed: ${path}`);
    assert.ok(sea.requiredSeedPaths.includes(path), `SEA seed: ${path}`);
    const skill = readFileSync(join(guideRoot, path), "utf8");
    assert.match(skill, new RegExp(`^name: ${name}$`, "mu"));
    assert.match(skill, name === "data-visualization" ? /```vega-lite/u : /CreateDocument/u);
  }
});
