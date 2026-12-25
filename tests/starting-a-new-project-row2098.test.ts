// Run with: pnpm exec tsx --test tests/starting-a-new-project-row2098.test.ts
// specs/starting-a-new-project.md (row 2098): the new-project interview skills are bundled, discovered,
// carry their Apache-2.0 notices, use Orvlet's tool names, keep the infer-then-confirm method and the
// saved-incrementally rule, and are seeded and recorded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { SpecCreateInputSchema } from "../apps/orvlet-cli/packages/contracts/src/tools/spec-graph.ts";
import { createNodeSkillAdapter } from "../apps/orvlet-cli/packages/adapters/src/skills/index.ts";
import { OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS } from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";
// @ts-expect-error -- plain ESM script without type declarations
import { officialSeaPlugins } from "../apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SKILLS = join(ROOT, "apps", "orvlet-cli", "packages", "orvlet-guide-plugin", "skills");
const read = (path: string) => readFileSync(join(SKILLS, path), "utf8");

test("both skills carry the Apache-2.0 notice and use Orvlet's tool names", () => {
  for (const file of ["starting-a-new-project/SKILL.md", "writing-specs/SKILL.md"]) {
    const text = read(file);
    assert.match(text, /SPDX-License-Identifier: Apache-2\.0/u, file);
    assert.match(text, /Copyright 2026 JetBrains s\.r\.o\./u, file);
    assert.match(text, /Modified by Orvlet contributors, 2026/u, file);
    const body = text.replace(/<!--[\s\S]*?-->/u, "");
    assert.doesNotMatch(body, /ask_user_question|spec_create|spec_update|web_search|fetch_content|\.thinkrail|thinkrail/iu, file);
  }
});

test("the interview infers then confirms, saves incrementally and offers alternatives research", () => {
  const text = read("starting-a-new-project/SKILL.md");
  assert.match(text, /\*\*Infer, then confirm\*\*/u);
  assert.match(text, /Never re-ask what the request already told you/u);
  assert.match(text, /\*\*Save incrementally\.\*\*/u);
  assert.match(text, /`SpecCreate` once, `file_path: "goal-and-requirements\.md"`/u);
  assert.match(text, /`SpecEditFrontmatter` `status: draft → active`/u);
  assert.match(text, /`WebSearch` and `WebFetch`/u);
  assert.match(text, /always offered, never forced/u);
  assert.match(text, /Alternatives Considered/u);
  for (const section of ["Overview", "Problem", "Capabilities", "Non-Goals"]) assert.match(text, new RegExp(section, "u"), section);
  assert.match(text, /depth/u);
});

test("the quality bar keeps goal documents short, honest and free of plans", () => {
  const text = read("writing-specs/SKILL.md");
  assert.match(text, /\*\*short, honest, on-rails\*\*/u);
  assert.match(text, /Never pad with `\[TBD\]`/u);
  assert.match(text, /No versions, releases, phases, MVP or v1\/v2 splits/u);
});

test("discovered without diagnostics, seeded in both lists and recorded", async () => {
  const outcome = await createNodeSkillAdapter({}).discoverSkills({
    workingDirectory: ROOT,
    roots: [{ path: SKILLS, scope: "system", source: "bundled", priority: 0 }],
  });
  for (const name of ["starting-a-new-project", "writing-specs"]) assert.ok(outcome.skills.some((skill) => skill.name === name), name);
  assert.equal(outcome.diagnostics.filter((d) => /starting-a-new-project|writing-specs/u.test(d.path ?? "")).length, 0);
  const seaGuide = (officialSeaPlugins as Array<{ name: string; requiredSeedPaths?: string[] }>).find((entry) => entry.name === "orvlet-guide");
  for (const file of ["skills/starting-a-new-project/SKILL.md", "skills/writing-specs/SKILL.md"]) {
    assert.ok(OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS.includes(file as never), file);
    assert.ok(seaGuide?.requiredSeedPaths?.includes(file), file);
  }
  const record = JSON.parse(readFileSync(join(ROOT, "third-party", "copied-components.json"), "utf8")) as Array<{ id: string; modifiedFiles?: string[] }>;
  const entry = record.find((candidate) => candidate.id === "JetBrains ThinkRail design gate workflow skills");
  assert.ok(entry?.modifiedFiles?.includes("apps/orvlet-cli/packages/orvlet-guide-plugin/skills/starting-a-new-project/SKILL.md"));
  assert.ok(entry?.modifiedFiles?.includes("apps/orvlet-cli/packages/orvlet-guide-plugin/skills/writing-specs/SKILL.md"));
});

test("the router sends a raw idea in an empty folder to the skill", () => {
  const router = read("choosing-a-workflow/SKILL.md");
  assert.match(router, /new project in an empty folder/u);
  const route = router.match(/Call `Skill` with `(\{"skill":"orvlet-guide:starting-a-new-project"\})`/u);
  assert.ok(route, "the router specifies a real Skill invocation");
  assert.equal(JSON.parse(route[1]!).skill, "orvlet-guide:starting-a-new-project");
  assert.match(router, /Do not draft, call Write, or substitute `writing-specs`/u);
});

test("the published save example is admitted by the runtime tool schema", () => {
  const text = read("starting-a-new-project/SKILL.md");
  const example = text.match(/```json\n([^`]+)\n```/u);
  assert.ok(example, "the skill supplies executable save arguments");
  const args = SpecCreateInputSchema.parse(JSON.parse(example[1]!));
  assert.equal(args.file_path, "goal-and-requirements.md");
  assert.equal(args.status, "draft");
  assert.equal(args.type, "goal-and-requirements");
  const { file_path, ...rest } = args;
  assert.equal(
    SpecCreateInputSchema.safeParse({ ...rest, path: file_path }).success,
    false,
    "the former path argument cannot create a draft",
  );
});

test("the setup dispatcher delegates empty projects to the same interview owner", () => {
  const dispatcher = read("setting-up-a-project/SKILL.md");
  const emptyRoute = dispatcher.split("\n").find((line) => line.startsWith("| **No specs, empty or near-empty repo**"));
  assert.ok(emptyRoute);
  assert.match(emptyRoute, /Call `Skill` with `skill: "orvlet-guide:starting-a-new-project"`/u);
  assert.match(emptyRoute, /incremental/u);
  assert.doesNotMatch(emptyRoute, /then draft a single/u);
});

test("raw-idea entry asks before saving and uses existing question and quality skills", () => {
  const text = read("starting-a-new-project/SKILL.md");
  const entry = text.slice(text.indexOf("## Start the interview now"), text.indexOf("## Method"));
  assert.match(entry, /orvlet-guide:asking-user-questions/u);
  assert.match(entry, /Call `AskUserQuestion`/u);
  assert.match(entry, /Wait for the tool's answer/u);
  assert.match(entry, /Do not write or draft the other sections yet/u);
  assert.match(entry, /orvlet-guide:writing-specs/u);
  assert.match(text, /`Read` the generated file, then replace the scaffold body/u);
});
