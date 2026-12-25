// Run with: pnpm exec tsx --test tests/import-codebase-skills-row2032.test.ts
// specs/spec-graph.md (row 2032): the bundled setting-up-a-project, importing-a-codebase and writing-specs
// skills are discovered, name Orvlet's tools, route to each other, carry the ThinkRail Apache-2.0 notice
// and are listed for seeding and the single-file build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { createNodeSkillAdapter } from "../apps/orvlet-cli/packages/adapters/src/skills/index.ts";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";
// @ts-expect-error -- plain ESM script without type declarations
import { officialSeaPlugins } from "../apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SKILLS = join(ROOT, "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills");
const NAMES = ["setting-up-a-project", "importing-a-codebase", "writing-specs"] as const;
const read = (name: string) => readFileSync(join(SKILLS, name, "SKILL.md"), "utf8");

test("row 2032: the three skills are discovered, seeded and listed for the single-file build", async () => {
  const adapter = createNodeSkillAdapter({});
  const outcome = await adapter.discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: SKILLS, scope: "system", source: "bundled", priority: 0 }],
  });
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find((entry) => entry.name === "orvlet-guide");
  for (const name of NAMES) {
    assert.ok(outcome.skills.find((entry) => entry.name === name), `${name} discovered`);
    assert.equal(outcome.diagnostics.filter((d) => d.path?.includes(name)).length, 0, `${name} has no discovery diagnostics`);
    assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes(`skills/${name}/SKILL.md` as never), `${name} seeded`);
    assert.ok(seaGuide?.requiredSeedPaths?.includes(`skills/${name}/SKILL.md`), `${name} in the single-file build`);
  }
});

test("row 2032: each skill keeps the ThinkRail Apache-2.0 notice and names Orvlet's tools, not the upstream ones", () => {
  for (const name of NAMES) {
    const body = read(name);
    assert.match(body, /Copyright 2026 JetBrains s\.r\.o\./u, name);
    assert.match(body, /Modified by Orvlet contributors, 2026/u, name);
    assert.match(body, /Modified by Orvlet:/u, name);
    assert.doesNotMatch(body, /spec_(grep|get|graph|create|update|delete|validate)/u, `${name}: no upstream tool names`);
    assert.doesNotMatch(body, /Set-up-project card/u, `${name}: no upstream-only UI`);
  }
});

test("row 2032: the importing flow drafts the goal, architecture and per-module specs and gates the hand-off on validation", () => {
  const body = read("importing-a-codebase");
  for (const tool of ["SpecCreate", "SpecValidate", "SpecEditFrontmatter", "SpecGrep", "AskUserQuestion"]) assert.match(body, new RegExp(`\`${tool}\``, "u"), tool);
  assert.match(body, /goal-and-requirements\.md/u);
  assert.match(body, /architecture\.md/u);
  assert.match(body, /SPEC\.md/u);
  assert.match(body, /`parent`/u);
  assert.match(body, /`depends-on`/u);
  assert.match(body, /Do not hand off a graph that fails validation/u);
  assert.match(body, /status: draft/u);
  assert.match(body, /review them in the Review\s+pane/u);
  assert.match(body, /Do not change any spec's status from `draft` yourself/u);
});

test("row 2032: the dispatcher routes an un-specced repository with code to the importing skill and everything else without redoing work", () => {
  const body = read("setting-up-a-project");
  assert.match(body, /`importing-a-codebase`/u);
  assert.match(body, /Already has specs/u);
  assert.match(body, /Do not redo it/u);
  assert.match(body, /`writing-specs`/u);
  assert.match(read("importing-a-codebase"), /`setting-up-a-project`/u);
});
