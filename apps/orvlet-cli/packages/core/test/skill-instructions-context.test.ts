import assert from "node:assert/strict";
import test from "node:test";
import type { ContextSourceSnapshot, SkillLoadOutcome } from "@orvlet/contracts";
import { ContextBuilder } from "../src/context/builder.ts";
import { createSubagentContextBuilder } from "../src/subagent/context-builder.ts";
import {
  createContextBuilderFromSnapshot,
  getSkillCatalog,
} from "../src/runtime/methods/context.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

const envInfo = {
  cwd: "/work",
  platform: "darwin",
  shell: "zsh",
  osVersion: "x",
  nodeVersion: "v24",
};
const skills: SkillLoadOutcome = {
  totalDiscovered: 1,
  diagnostics: [],
  skills: [
    {
      name: "fixture-skill",
      description: "CATALOG_SENTINEL",
      path: "/work/skills/fixture/SKILL.md",
      directory: "/work/skills/fixture",
      rootPath: "/work/skills",
      scope: "project",
      source: "orvlet",
      safeToAutoLoad: true,
      frontmatterKeys: ["name", "description"],
    },
  ],
};
const base = { workingDirectory: "/work", envInfo, skills, guidanceToolNames: ["Skill"] };
const hasCatalog = (result: ReturnType<ContextBuilder["build"]>) =>
  result.metaUserAttachments.some((entry) => entry.source === "skills_listing");
const text = (result: ReturnType<ContextBuilder["build"]>) =>
  result.sections.map((section) => section.content).join("\n");

test("direct context API defaults on and false removes only automatic skills and guidance", () => {
  for (const skillInstructionsEnabled of [undefined, true, false]) {
    const builder = new ContextBuilder({
      ...base,
      skillInstructionsEnabled,
      workspaceInstructions: "WORKSPACE_SENTINEL",
    });
    builder.addSection({
      name: "Explicit context",
      source: "custom",
      content: "CALLER_CONTENT",
    } as never);
    const result = builder.build();
    assert.equal(hasCatalog(result), skillInstructionsEnabled !== false);
    assert.equal(
      text(result).includes("When the user types `/<skill-name>`"),
      skillInstructionsEnabled !== false,
    );
    assert.ok(text(result).includes("WORKSPACE_SENTINEL"));
    assert.ok(text(result).includes("CALLER_CONTENT"));
    assert.equal(skills.skills.length, 1, "projection never modifies discovery");
  }
});

test("existing profile/tool gates remain and custom prompts still obey the catalog switch", () => {
  for (const promptProfile of ["compact", "minimal"] as const)
    assert.equal(
      hasCatalog(
        new ContextBuilder({ ...base, promptProfile, skillInstructionsEnabled: true }).build(),
      ),
      false,
    );
  assert.equal(
    hasCatalog(
      new ContextBuilder({
        ...base,
        guidanceToolNames: [],
        skillInstructionsEnabled: true,
      }).build(),
    ),
    false,
  );
  for (const skillInstructionsEnabled of [false, true]) {
    const result = new ContextBuilder({
      ...base,
      customSystemPrompt: "EXPLICIT_PROMPT",
      skillInstructionsEnabled,
    }).build();
    assert.equal(hasCatalog(result), skillInstructionsEnabled);
    assert.ok(text(result).includes("EXPLICIT_PROMPT"));
  }
});

test("direct subagent context API defaults on, suppresses catalog when false, and keeps its prompt", () => {
  for (const skillInstructionsEnabled of [undefined, false, true]) {
    const result = createSubagentContextBuilder({
      envInfo,
      skills,
      agentPrompt: "CHILD_PROMPT",
      skillInstructionsEnabled,
    }).build();
    assert.equal(hasCatalog(result), skillInstructionsEnabled !== false);
    assert.ok(text(result).includes("CHILD_PROMPT"));
  }
});

test("runtime main and subagent context paths forward the setting while catalog queries remain available", async () => {
  const snapshot = { workingDirectory: "/work", envInfo, diagnostics: [] } as ContextSourceSnapshot;
  for (const child of [false, true])
    for (const skillInstructionsEnabled of [undefined, false, true]) {
      let initialized = 0;
      const runtime = {
        config: {
          skillInstructionsEnabled,
          ...(child ? { subagentContext: { agentPrompt: "CHILD_PROMPT" } } : {}),
        },
        skillLoadOutcome: skills,
        getTools: () => [{ name: "Skill" }],
        ensureContextInitialized: async () => {
          initialized++;
        },
      } as unknown as AgentRuntimeInternal;
      const result = createContextBuilderFromSnapshot.call(runtime, snapshot).build();
      assert.equal(hasCatalog(result), skillInstructionsEnabled !== false);
      const catalog = await getSkillCatalog.call(runtime, {} as never);
      assert.equal(initialized, 1);
      assert.deepEqual(catalog, skills);
      catalog.skills[0]!.description = "local projection";
      assert.equal(skills.skills[0]!.description, "CATALOG_SENTINEL");
    }
});
