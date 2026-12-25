// Row 251: profile-owned local home and skill allowlist behavior.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { SkillMetadata, SkillPort } from "@orvlet/contracts";
import {
  constrainSkillPortToAgentProfile,
  resolveAgentProfileHomeRoot,
  resolveAgentProfileSkillsRoot,
} from "../src/skills.ts";

function skill(name: string, qualifiedName?: string): SkillMetadata {
  return {
    name,
    description: `${name} skill`,
    ...(qualifiedName ? { qualifiedName } : {}),
    path: `/skills/${name}/SKILL.md`,
    directory: `/skills/${name}`,
    rootPath: "/skills",
    scope: "user",
    source: "orvlet",
    safeToAutoLoad: false,
    frontmatterKeys: ["name", "description"],
  };
}

test("a profile home is opaque-keyed beneath the CLI storage root", () => {
  const key = "a".repeat(32);
  const home = resolveAgentProfileHomeRoot("/local/orvlet/cli", key);
  assert.equal(home, join("/local/orvlet/cli", "agent-profile-homes", key));
  assert.deepEqual(resolveAgentProfileSkillsRoot("/local/orvlet/cli", key), {
    path: join(home, "skills"),
    scope: "user",
    source: "orvlet",
    priority: 0,
  });
  assert.throws(
    () => resolveAgentProfileHomeRoot("/local/orvlet/cli", "../credentials"),
    /invalid/u,
  );
});

test("a main-agent profile allowlist filters discovery and refuses unlisted loads", async () => {
  const discovered = [
    skill("docs-reference"),
    skill("local-guides", "research:local-guides"),
    skill("other"),
  ];
  let loadedName: string | undefined;
  const port: SkillPort = {
    async discoverSkills() {
      return { diagnostics: [], skills: discovered, totalDiscovered: discovered.length };
    },
    async loadSkill(request) {
      loadedName = request.name;
      return {
        metadata: discovered.find(
          (entry) => entry.name === request.name || entry.qualifiedName === request.name,
        )!,
        content: "instructions",
        baseDirectory: "/skills",
        bytesRead: 12,
        sizeBytes: 12,
        truncated: false,
      };
    },
  };
  const scoped = constrainSkillPortToAgentProfile(port, [
    "docs-reference",
    "research:local-guides",
  ]);
  const outcome = await scoped.discoverSkills({ workingDirectory: "/workspace" });
  assert.deepEqual(
    outcome.skills.map(({ name }) => name),
    ["docs-reference", "local-guides"],
  );
  assert.equal(outcome.totalDiscovered, 2);
  await scoped.loadSkill({ name: "research:local-guides", workingDirectory: "/workspace" });
  assert.equal(loadedName, "research:local-guides");
  await assert.rejects(
    scoped.loadSkill({ name: "other", workingDirectory: "/workspace" }),
    /not available in the active agent profile/u,
  );

  const none = constrainSkillPortToAgentProfile(port, []);
  assert.deepEqual((await none.discoverSkills({ workingDirectory: "/workspace" })).skills, []);
});
