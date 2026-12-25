// Run with: pnpm exec tsx --test tests/spec-graph-skill-row2025.test.ts
// specs/spec-graph.md (row 2025): the bundled spec-graph skill is discovered, names Orvlet's tools,
// carries the ThinkRail Apache-2.0 notice and is listed for seeding and the single-file build.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { createNodeSkillAdapter } from "../apps/orvlet-cli/packages/adapters/src/skills/index.ts";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";
// @ts-expect-error -- plain ESM script without type declarations
import { officialSeaPlugins } from "../apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SKILLS = join(ROOT, "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills");

test("row 2025: the spec-graph skill is discovered, names the Orvlet tools and keeps its upstream notice", async () => {
  const file = join(SKILLS, "spec-graph", "SKILL.md");
  assert.ok(existsSync(file));
  const body = readFileSync(file, "utf8");
  assert.match(body, /Copyright 2026 JetBrains s\.r\.o\./u);
  assert.match(body, /Modified by Orvlet/u);
  for (const tool of ["SpecGrep", "SpecGet", "SpecSlice", "SpecCreate", "SpecEditFrontmatter", "SpecValidate"]) {
    assert.match(body, new RegExp(`\`${tool}\``, "u"), tool);
  }
  assert.doesNotMatch(body, /spec_(grep|get|graph|create|update|delete|validate)/u, "no upstream tool names remain");

  assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes("skills/spec-graph/SKILL.md"));
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find((entry) => entry.name === "orvlet-guide");
  assert.ok(seaGuide?.requiredSeedPaths?.includes("skills/spec-graph/SKILL.md"));

  const adapter = createNodeSkillAdapter({});
  const outcome = await adapter.discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: SKILLS, scope: "system", source: "bundled", priority: 0 }],
  });
  const skill = outcome.skills.find((entry) => entry.name === "spec-graph");
  assert.ok(skill, "spec-graph skill must be discovered");
  assert.equal(outcome.diagnostics.filter((d) => d.path?.includes("spec-graph")).length, 0);
});
