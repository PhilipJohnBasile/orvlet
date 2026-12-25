// Run with: pnpm exec tsx --test tests/careful-engineer-skill-row1700.test.ts
// specs/careful-engineer-skill.md (row 1700): opt-in careful-engineer method skill with MIT notice.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { createNodeSkillAdapter } from "../apps/orvlet-cli/packages/adapters/src/skills/index.ts";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";
// @ts-expect-error -- plain ESM script without type declarations
import { officialSeaPlugins } from "../apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";
import { buildOrvletGuideRuleSection } from "../apps/orvlet-cli/packages/core/src/context/sections/skills.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SKILL_DIR = join(
  ROOT,
  "apps",
  "orvlet-cli",
  "packages",
  "orvlet-guide-plugin",
  "skills",
  "careful-engineer",
);

test("row 1700: careful-engineer skill is discovered, carries its MIT notice, and stays opt-in", async () => {
  assert.ok(existsSync(join(SKILL_DIR, "SKILL.md")));
  assert.ok(existsSync(join(SKILL_DIR, "LICENSE-MIT.txt")));

  const license = readFileSync(join(SKILL_DIR, "LICENSE-MIT.txt"), "utf8");
  assert.match(license, /^MIT License/mu);
  assert.match(license, /Copyright \(c\) 2026 Philip John Basile/u);

  const skillBody = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  assert.match(skillBody, /LICENSE-MIT\.txt/u);
  assert.match(skillBody, /understand -> act -> verify -> report/u);
  assert.match(skillBody, /End-of-turn gate/u);

  assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes("skills/careful-engineer/SKILL.md"));
  assert.ok(
    OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes("skills/careful-engineer/LICENSE-MIT.txt"),
  );
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find(
    (entry) => entry.name === "orvlet-guide",
  );
  assert.ok(seaGuide?.requiredSeedPaths?.includes("skills/careful-engineer/SKILL.md"));
  assert.ok(seaGuide?.requiredSeedPaths?.includes("skills/careful-engineer/LICENSE-MIT.txt"));

  const adapter = createNodeSkillAdapter({});
  const outcome = await adapter.discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: join(SKILL_DIR, ".."), scope: "system", source: "bundled", priority: 0 }],
  });
  const skill = outcome.skills.find((entry) => entry.name === "careful-engineer");
  assert.ok(skill, "careful-engineer skill must be discovered without diagnostics");
  assert.equal(
    outcome.diagnostics.filter((d) => d.path?.includes("careful-engineer")).length,
    0,
  );

  // Verify it does not trigger the automatic system-prompt rule when only careful-engineer is present.
  const onlyCareful = {
    skills: [
      {
        ...skill,
        qualifiedName: "orvlet-guide:careful-engineer",
        pluginName: "orvlet-guide",
        pluginId: "orvlet-guide@orvlet-plugins-official",
      },
    ],
    diagnostics: [],
  };
  assert.equal(buildOrvletGuideRuleSection(onlyCareful as never), null);
});
