// Run with: pnpm exec tsx --test tests/write-in-my-style.test.ts
// Parity ledger row 965: Write in my style (Codex: Missing -> Have).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolveSkillDisplayDescription } from "../packages/ui/src/lib/builtinSkillI18n.js";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.js";

test("write-in-my-style skill exists in .agents/skills with required frontmatter", async () => {
  const filePath = join(process.cwd(), ".agents/skills/write-in-my-style/SKILL.md");
  const content = await readFile(filePath, "utf8");

  assert.match(content, /^---\s*\n/u);
  assert.match(content, /name:\s*write-in-my-style/u);
  assert.match(content, /description:\s*".*"/u);
  assert.match(content, /when_to_use:\s*".*"/u);
  assert.match(content, /specs\/knowledge-collections\.md/u);
});

test("write-in-my-style skill is bundled in orvlet-guide-plugin with official seed declarations", async () => {
  const pluginSkillPath = join(
    process.cwd(),
    "apps/orvlet-cli/packages/orvlet-guide-plugin/skills/write-in-my-style/SKILL.md",
  );
  const content = await readFile(pluginSkillPath, "utf8");
  assert.ok(content.length > 200);

  const hasSeedPath = (OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS as readonly string[]).includes(
    "skills/write-in-my-style/SKILL.md",
  );
  assert.equal(hasSeedPath, true, "skills/write-in-my-style/SKILL.md must be a required seed path");
});

test("builtin skill i18n provides description for write-in-my-style", () => {
  const desc = resolveSkillDisplayDescription({
    name: "write-in-my-style",
    description: "Fallback description",
    path: "/orvlet-plugins-official/orvlet-guide/skills/write-in-my-style/SKILL.md",
    scope: "plugin",
    pluginName: "orvlet-guide",
  });

  assert.match(desc, /writing style|voice|tone/i);
  assert.notEqual(desc, "Fallback description");
});
