// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/skill-additional-roots.test.ts
// Skills inherited from other agent tools (specs/config-inheritance.md) are searched after Orvlet's
// own roots and never replace a skill name Orvlet already provides.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeSkillAdapter } from "../src/skills/index.ts";

async function skill(directory: string, name: string, description: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${description}\n`);
}

test("additional roots: loaded after Orvlet roots; a taken name is skipped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-skill-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "work");
  await skill(join(workspace, ".orvlet", "skills", "review"), "review", "orvlet review");
  await skill(join(workspace, ".claude", "skills", "review"), "review", "claude review");
  await skill(join(workspace, ".claude", "skills", "ship"), "ship", "claude ship");
  const adapter = createNodeSkillAdapter({ homeDirectory: home });
  const additionalRoots = [
    { path: join(workspace, ".claude", "skills", "review"), scope: "project" as const, source: "agents" as const, priority: 1_000_000 },
    { path: join(workspace, ".claude", "skills", "ship"), scope: "project" as const, source: "agents" as const, priority: 1_000_001 },
  ];
  const outcome = await adapter.discoverSkills({ workingDirectory: workspace, additionalRoots });
  const byName = new Map(outcome.skills.map((entry) => [entry.name, entry.description]));
  assert.equal(byName.get("review"), "orvlet review");
  assert.equal(byName.get("ship"), "claude ship");
  const loaded = await adapter.loadSkill({ name: "ship", workingDirectory: workspace, additionalRoots });
  assert.match(loaded.content, /Body of claude ship/u);
  await assert.rejects(adapter.loadSkill({ name: "ship", workingDirectory: workspace }), /Skill not found/u);
});
