// Run with: pnpm exec tsx --test tests/design-gate-skills-row2047.test.ts
// specs/design-gate.md (row 2047): the bundled design-gate workflow skills are discovered, carry their
// Apache-2.0 notices, use Orvlet's tool names and paths, and are in both seed lists and the licence record.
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
const FILES = [
  "choosing-a-workflow/SKILL.md",
  "brainstorming/SKILL.md",
  "brainstorming/fixing-a-bug.md",
  "asking-user-questions/SKILL.md",
];
const read = (path: string) => readFileSync(join(SKILLS, path), "utf8");

test("each skill file exists with the Apache-2.0 notice and no ThinkRail tool names or paths", () => {
  for (const file of FILES) {
    assert.ok(existsSync(join(SKILLS, file)), file);
    const text = read(file);
    assert.match(text, /SPDX-License-Identifier: Apache-2\.0/u, file);
    assert.match(text, /Copyright 2026 JetBrains s\.r\.o\./u, file);
    assert.match(text, /Modified by Orvlet contributors, 2026/u, file);
    const body = text.replace(/<!--[\s\S]*?-->/u, "");
    assert.doesNotMatch(body, /ask_user_question|spec_create|\.thinkrail|thinkrail|pi mcp/iu, `${file} still names a ThinkRail tool or path`);
  }
});

test("the workflow keeps the gate's rules: product before technical, rejected alternatives, no edits before approval, bug classes", () => {
  const brainstorming = read("brainstorming/SKILL.md");
  assert.match(brainstorming, /Do not implement until the design is accepted/u);
  assert.match(brainstorming, /\*\*Product phase\.\*\*/u);
  assert.match(brainstorming, /\*\*Technical phase\.\*\*/u);
  assert.match(brainstorming, /alternative you rejected/u);
  assert.match(brainstorming, /\.orvlet\/context\/TASK-<slug>\.md/u);
  assert.match(brainstorming, /SpecCreate/u);
  const bug = read("brainstorming/fixing-a-bug.md");
  for (const label of ["Silent", "Wrong", "Right", "Feature"]) assert.match(bug, new RegExp(`\\*\\*${label}\\*\\*`, "u"));
  assert.match(read("asking-user-questions/SKILL.md"), /`AskUserQuestion`/u);
  const router = read("choosing-a-workflow/SKILL.md");
  assert.match(router, /a typo, documentation or\s+configuration-only edit/iu);
  assert.match(router, /it never skips it/u);
});

test("the skills are discovered without diagnostics and listed in both seed lists", async () => {
  const outcome = await createNodeSkillAdapter({}).discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: SKILLS, scope: "system", source: "bundled", priority: 0 }],
  });
  for (const name of ["choosing-a-workflow", "brainstorming", "asking-user-questions"]) {
    assert.ok(outcome.skills.some((skill) => skill.name === name), `${name} is discovered`);
  }
  assert.equal(outcome.diagnostics.filter((d) => /choosing-a-workflow|brainstorming|asking-user-questions/u.test(d.path ?? "")).length, 0);
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find((entry) => entry.name === "orvlet-guide");
  for (const file of FILES.map((entry) => `skills/${entry}`)) {
    assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes(file as never), `${file} in the bootstrap seed list`);
    assert.ok(seaGuide?.requiredSeedPaths?.includes(file), `${file} in the SEA seed list`);
  }
});

test("the copy is recorded in the third-party record and the notices", () => {
  const record = JSON.parse(readFileSync(join(ROOT, "third-party", "copied-components.json"), "utf8")) as Array<{ id: string; modifiedFiles?: string[]; license: string }>;
  const entry = record.find((candidate) => candidate.id === "JetBrains ThinkRail design gate workflow skills");
  assert.ok(entry);
  assert.equal(entry.license, "Apache-2.0");
  for (const file of FILES) {
    assert.ok(entry.modifiedFiles?.includes(`apps/orvlet-cli/packages/orvlet-guide-plugin/skills/${file}`), file);
  }
  assert.match(readFileSync(join(ROOT, "THIRD-PARTY-NOTICES.md"), "utf8"), /JetBrains ThinkRail design gate workflow skills/u);
});
