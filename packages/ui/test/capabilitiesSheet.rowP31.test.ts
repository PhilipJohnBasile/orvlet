import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_SECTION_IDS, CAPABILITY_SECTION_IDS, MODEL_SECTION_IDS, isAgentSection, isCapabilitySection, isModelSection, settingsNavGroupsFor } from "../src/settings/capabilitiesSheetModel.js";
import type { SettingsSectionId } from "../src/lib/settingsNavigation.js";

const CAP = { capabilities: "cap", models: "mod" };
const section = (id: string) => ({ id: id as SettingsSectionId });
const groups = [
  { id: "basics", titleId: "b", sections: [section("general"), section("appearance")] },
  { id: "tools", titleId: "t", sections: [section("plugin"), section("mcp"), section("connectors"), section("mcpApps"), section("skill"), section("commands"), section("extensions")] },
  { id: "agents", titleId: "a", sections: [section("subagents"), section("codingAgents"), section("memory")] },
];

test("the classic layout and non-capability pages keep the nav unchanged", () => {
  assert.deepEqual(settingsNavGroupsFor(groups, "classic", "plugin", CAP).map((g) => g.id), ["basics", "tools", "agents"]);
  assert.deepEqual(settingsNavGroupsFor(groups, "new", "general", CAP).map((g) => g.id), ["basics", "tools", "agents"]);
});

test("the new layout on a capability page groups sections into titled parent groups in sheet order", () => {
  const nav = settingsNavGroupsFor(groups, "new", "mcp", CAP);
  assert.deepEqual(nav.map((g) => g.id), [
    "capabilities-extensions",
    "capabilities-integrations",
    "capabilities-agents",
  ]);
  assert.deepEqual(nav.flatMap((g) => g.sections.map((s) => s.id)), [
    "plugin",
    "skill",
    "commands",
    "extensions",
    "mcp",
    "mcpApps",
    "connectors",
    "subagents",
  ]);
});

test("a section the platform does not offer is left out; with none offered the nav stays", () => {
  const partial = [{ id: "tools", titleId: "t", sections: [section("plugin"), section("skill")] }];
  assert.deepEqual(settingsNavGroupsFor(partial, "new", "plugin", CAP)[0]!.sections.map((s) => s.id), ["plugin", "skill"]);
  assert.deepEqual(settingsNavGroupsFor([{ id: "x", titleId: "x", sections: [section("general")] }], "new", "plugin", CAP).map((g) => g.id), ["x"]);
});

test("every capability id is recognised and nothing else is", () => {
  for (const id of CAPABILITY_SECTION_IDS) assert.equal(isCapabilitySection(id), true);
  assert.equal(isCapabilitySection("general" as SettingsSectionId), false);
});

// Row P2-1: the Models sheet.
const modelGroups = [
  { id: "basics", titleId: "b", sections: [section("general")] },
  {
    id: "models",
    titleId: "m",
    sections: [
      section("modelProvider"),
      section("localModels"),
      section("modelLibrary"),
      section("modelEngine"),
      section("autoTune"),
      section("engineApi"),
      section("modelMedia"),
      section("modelLab"),
      section("weightSpace"),
      section("modelComparisons"),
      section("evaluations"),
    ],
  },
];

test("the new layout on a model page groups sections into Models, Engine & lab, and Benchmarks", () => {
  const nav = settingsNavGroupsFor(modelGroups, "new", "modelProvider", CAP);
  assert.deepEqual(nav.map((g) => g.id), ["models-core", "models-engine", "models-benchmarks"]);
  assert.deepEqual(nav[0]!.sections.map((s) => s.id), ["localModels", "modelLibrary", "modelProvider"]);
  assert.deepEqual(nav[1]!.sections.map((s) => s.id), ["modelEngine", "autoTune", "engineApi", "modelMedia", "modelLab", "weightSpace"]);
  assert.deepEqual(nav[2]!.sections.map((s) => s.id), ["modelComparisons", "evaluations"]);
  assert.deepEqual(settingsNavGroupsFor(modelGroups, "classic", "modelProvider", CAP).map((g) => g.id), ["basics", "models"]);
});

test("model ids are recognised and are not capability ids", () => {
  for (const id of MODEL_SECTION_IDS) {
    assert.equal(isModelSection(id), true);
    assert.equal(isCapabilitySection(id), false);
  }
});

// Row P3-2: one Agents tab.
test("agent pages share one Agents tab and every agent page stays inside the sheet", () => {
  const nav = settingsNavGroupsFor(groups, "new", "codingAgents", { ...CAP, agents: "agents" });
  assert.deepEqual(nav.map((g) => g.id), [
    "capabilities-extensions",
    "capabilities-integrations",
    "capabilities-agents",
  ]);
  const ids = nav.flatMap((g) => g.sections.map((s) => s.id));
  assert.ok(ids.includes("subagents") && !ids.includes("codingAgents") && !ids.includes("dot"));
  const subagents = nav.flatMap((g) => g.sections).find((s) => s.id === "subagents") as { titleId?: string };
  assert.equal(subagents.titleId, "agents");
  for (const id of AGENT_SECTION_IDS) {
    assert.equal(isAgentSection(id), true);
    assert.equal(isCapabilitySection(id), true);
  }
  assert.equal(isAgentSection("plugin" as SettingsSectionId), false);
});
