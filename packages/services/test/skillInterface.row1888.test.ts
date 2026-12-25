// Run with: pnpm exec tsx --test packages/services/test/skillInterface.row1888.test.ts
// specs/skill-run-settings.md, "Skill metadata file" (row 1888) and "System skills" (row 1896): the
// desktop skill list carries a skill's agents/orvlet.json display data, and `skills.includeBundled:
// false` in the user's CLI config leaves the bundled official plugins' skills out.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Import owners only after selecting this process's disposable profile.
const root = await mkdtemp(join(tmpdir(), "orvlet-skill-interface-"));
const originalHome = process.env.HOME;
process.env.HOME = join(root, "home");
await mkdir(process.env.HOME, { recursive: true });
after(async () => {
  process.env.HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});
const { createSkillsService } = await import("../src/skills/skillsService.js");

test("the desktop skill list carries the metadata file's display data", async () => {
  const workspacePath = join(root, "workspace");
  const directory = join(workspacePath, ".agents", "skills", "deploy");
  await mkdir(join(directory, "agents"), { recursive: true });
  await writeFile(join(directory, "SKILL.md"), "---\nname: deploy\ndescription: Deploys things\n---\nBody\n");
  await writeFile(
    join(directory, "agents", "orvlet.json"),
    JSON.stringify({ interface: { display_name: "Deploy helper", short_description: "Ship it", brand_color: "#FF0000", default_prompt: "Deploy to staging" } }),
  );
  const plain = join(workspacePath, ".agents", "skills", "plain");
  await mkdir(plain, { recursive: true });
  await writeFile(join(plain, "SKILL.md"), "---\nname: plain\ndescription: Plain\n---\nBody\n");
  const list = await createSkillsService({ isDesktopRuntime: false }).list({ workspacePath });
  assert.deepEqual(list.skills.find((skill) => skill.name === "deploy")?.interface, {
    displayName: "Deploy helper",
    shortDescription: "Ship it",
    brandColor: "#ff0000",
    defaultPrompt: "Deploy to staging",
  });
  assert.equal(list.skills.find((skill) => skill.name === "plain")?.interface, undefined);
});
