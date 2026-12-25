// Run with: pnpm exec tsx --test tests/shipping-a-pr-skill-row2053.test.ts
// specs/shipping-a-pr-skill.md (row 2053): the bundled shipping-a-pr skill is discovered, carries the
// ThinkRail Apache-2.0 notice, names the five gates and is listed for seeding and the single-file build.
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

test("row 2053: shipping-a-pr skill is discovered, names its gates and keeps its upstream notice", async () => {
  const body = readFileSync(join(SKILLS, "shipping-a-pr", "SKILL.md"), "utf8");
  assert.match(body, /Copyright 2026 JetBrains s\.r\.o\./u);
  assert.match(body, /Modified by Orvlet:/u);
  for (const gate of ["Committed, clean worktree", "Fresh base", "Clean branch", "Verification evidence", "Self-review"]) {
    assert.ok(body.includes(gate), gate);
  }
  assert.doesNotMatch(body, /\.thinkrail/u);

  assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes("skills/shipping-a-pr/SKILL.md"));
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find((entry) => entry.name === "orvlet-guide");
  assert.ok(seaGuide?.requiredSeedPaths?.includes("skills/shipping-a-pr/SKILL.md"));

  const outcome = await createNodeSkillAdapter({}).discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: SKILLS, scope: "system", source: "bundled", priority: 0 }],
  });
  assert.ok(outcome.skills.find((entry) => entry.name === "shipping-a-pr"), "skill must be discovered");
  assert.equal(outcome.diagnostics.filter((d) => d.path?.includes("shipping-a-pr")).length, 0);
});
