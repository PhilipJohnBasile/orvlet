// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/skill-interface-row1888.test.ts
// specs/skill-run-settings.md, "Skill metadata file" (row 1888): a skill's agents/orvlet.json gives
// the display name, short description, icon, brand colour and default prompt for the skill picker.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSkillInterface } from "@orvlet/shared/skill-interface";
import { createNodeSkillAdapter } from "../src/skills/index.ts";

async function skillRoot(t: test.TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-skill-interface-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return [{ path: root, scope: "user" as const, source: "orvlet" as const, priority: 1 }];
}

const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} description\n---\nBody\n`;

test("the metadata file reaches the discovered skill", async (t) => {
  const roots = await skillRoot(t, {
    "deploy/SKILL.md": skill("deploy"),
    "deploy/agents/orvlet.json": JSON.stringify({
      interface: {
        display_name: "Deploy helper",
        short_description: "Ship a release safely",
        icon: "🚀",
        brand_color: "#0A84FF",
        default_prompt: "Deploy the current branch to staging",
      },
    }),
    "plain/SKILL.md": skill("plain"),
  });
  const outcome = await createNodeSkillAdapter().discoverSkills({ workingDirectory: tmpdir(), roots });
  const deploy = outcome.skills.find((entry) => entry.name === "deploy");
  assert.deepEqual(deploy?.interface, {
    displayName: "Deploy helper",
    shortDescription: "Ship a release safely",
    icon: "🚀",
    brandColor: "#0a84ff",
    defaultPrompt: "Deploy the current branch to staging",
  });
  assert.equal(outcome.skills.find((entry) => entry.name === "plain")?.interface, undefined);
  assert.deepEqual(outcome.diagnostics, []);
});

test("camelCase keys, top-level keys, bounds and unsafe values", () => {
  assert.deepEqual(parseSkillInterface({ displayName: "A", brandColor: "#abc", defaultPrompt: "p" }), {
    displayName: "A",
    brandColor: "#abc",
    defaultPrompt: "p",
  });
  const unsafe = parseSkillInterface({
    interface: { icon: "../../secret.png", brand_color: "red", display_name: "x".repeat(500) },
  });
  assert.equal(unsafe?.icon, undefined, "an icon path that leaves the skill folder is dropped");
  assert.equal(unsafe?.brandColor, undefined, "only hex colours are kept");
  assert.equal(unsafe?.displayName?.length, 64);
  assert.equal(parseSkillInterface("nope"), undefined);
  assert.equal(parseSkillInterface({}), undefined);
  assert.equal(parseSkillInterface({ interface: { icon: "assets/icon.png" } })?.icon, "assets/icon.png");
});

test("an invalid or oversized metadata file warns and the skill still loads", async (t) => {
  const roots = await skillRoot(t, {
    "broken/SKILL.md": skill("broken"),
    "broken/agents/orvlet.json": "{ not json",
    "huge/SKILL.md": skill("huge"),
    "huge/agents/orvlet.json": JSON.stringify({ display_name: "x", filler: "y".repeat(40_000) }),
  });
  const outcome = await createNodeSkillAdapter().discoverSkills({ workingDirectory: tmpdir(), roots });
  assert.deepEqual(outcome.skills.map((entry) => entry.name).sort(), ["broken", "huge"]);
  assert.equal(outcome.skills.every((entry) => entry.interface === undefined), true);
  assert.equal(outcome.diagnostics.filter((entry) => entry.severity === "warning").length, 2);
});
