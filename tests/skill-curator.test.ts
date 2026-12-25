// Run with: pnpm exec tsx --test tests/skill-curator.test.ts
// specs/skill-curator.md: the usage record, duplicates, overlaps and unused skills.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  SKILL_USAGE_MAX_ENTRIES,
  analyzeSkills,
  descriptionSimilarity,
  parseSkillUsageFile,
  parseSkillUsageText,
  recordSkillUse,
  type CuratorSkill,
} from "../packages/shared/src/skill-curator.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function skill(overrides: Partial<CuratorSkill> & { name: string }): CuratorSkill {
  return {
    id: overrides.name,
    description: "",
    path: `/skills/${overrides.name}/SKILL.md`,
    location: "user",
    enabled: true,
    ...overrides,
  };
}

test("uses are counted per skill file; bad entries are dropped; the record is bounded", () => {
  let file = parseSkillUsageText(undefined, NOW);
  assert.equal(file.since, NOW);
  file = recordSkillUse(file, { path: "/a/SKILL.md", name: "a", at: NOW + 1 });
  file = recordSkillUse(file, { path: "/a/SKILL.md", name: "a", at: NOW + 2 });
  assert.deepEqual(file.skills["/a/SKILL.md"], { name: "a", count: 2, lastUsedAt: NOW + 2, recent: [NOW + 1, NOW + 2] });
  const parsed = parseSkillUsageFile(
    { version: 1, since: NOW, skills: { "/a/SKILL.md": { name: "a", count: 2, lastUsedAt: NOW }, relative: { name: "b", count: 1, lastUsedAt: NOW }, "/c": { name: "c", count: -1, lastUsedAt: NOW } } },
    NOW,
  );
  assert.deepEqual(Object.keys(parsed.skills), ["/a/SKILL.md"]);
  let big = parseSkillUsageText(undefined, NOW);
  for (let index = 0; index <= SKILL_USAGE_MAX_ENTRIES; index += 1) {
    big = recordSkillUse(big, { path: `/s/${index}`, name: `s${index}`, at: NOW + index });
  }
  assert.equal(Object.keys(big.skills).length, SKILL_USAGE_MAX_ENTRIES);
  assert.equal(big.skills["/s/0"], undefined, "the least recently used entry is dropped");
});

test("duplicates are the same name in different locations", () => {
  const report = analyzeSkills(
    [skill({ name: "deploy", location: "user" }), skill({ name: "Deploy", path: "/p/deploy/SKILL.md", location: "project" }), skill({ name: "other" })],
    parseSkillUsageText(undefined, NOW),
    NOW,
  );
  assert.deepEqual(report.duplicates.map((group) => [group.name, group.skills.map((s) => s.location)]), [["deploy", ["user", "project"]]]);
});

test("overlaps: similar descriptions or one name inside another", () => {
  assert.ok(descriptionSimilarity("Create release notes from merged pull requests", "Write release notes from merged pull requests") >= 0.5);
  assert.ok(descriptionSimilarity("Format Swift code", "Deploy the website to production") < 0.2);
  const report = analyzeSkills(
    [
      skill({ name: "release-notes", description: "Create release notes from merged pull requests" }),
      skill({ name: "changelog", description: "Write release notes from merged pull requests" }),
      skill({ name: "swift-format", description: "Format Swift code" }),
      skill({ name: "swift-format-strict", description: "Strict mode" }),
      skill({ name: "disabled", description: "Create release notes from merged pull requests", enabled: false }),
    ],
    parseSkillUsageText(undefined, NOW),
    NOW,
  );
  assert.deepEqual(
    report.overlaps.map((pair) => [pair.left.name, pair.right.name]).toSorted(),
    [["release-notes", "changelog"], ["swift-format", "swift-format-strict"]].toSorted(),
  );
});

test("unused: never used after 30 days of counting, or not used for 90 days", () => {
  const skills = [skill({ name: "fresh" }), skill({ name: "stale" }), skill({ name: "never" }), skill({ name: "off", enabled: false })];
  const young = { version: 1 as const, since: NOW - 5 * DAY, skills: {} };
  assert.deepEqual(analyzeSkills(skills, young, NOW).unused, [], "too early to call anything unused");
  const usage = {
    version: 1 as const,
    since: NOW - 120 * DAY,
    skills: {
      "/skills/fresh/SKILL.md": { name: "fresh", count: 3, lastUsedAt: NOW - DAY },
      "/skills/stale/SKILL.md": { name: "stale", count: 1, lastUsedAt: NOW - 100 * DAY },
    },
  };
  const report = analyzeSkills(skills, usage, NOW);
  assert.deepEqual(report.unused.map((item) => [item.skill.name, item.reason]), [["stale", "notRecently"], ["never", "neverUsed"]]);
  assert.equal(report.skills.find((item) => item.name === "fresh")?.uses, 3);
});

test("the module does no I/O and names no network API", () => {
  const source = readFileSync(new URL("../packages/shared/src/skill-curator.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from "node:|fetch\(|XMLHttpRequest|WebSocket/u);
});

test("the check lists each skill's estimated context cost and its uses in the last 30 days (row 1769)", () => {
  let usage = parseSkillUsageText(undefined, NOW - 100 * DAY);
  usage = recordSkillUse(usage, { path: "/skills/deploy/SKILL.md", name: "deploy", at: NOW - 60 * DAY });
  usage = recordSkillUse(usage, { path: "/skills/deploy/SKILL.md", name: "deploy", at: NOW - 5 * DAY });
  usage = recordSkillUse(usage, { path: "/skills/deploy/SKILL.md", name: "deploy", at: NOW - 1 * DAY });
  const skills = [
    skill({ name: "deploy", description: "Ship a release to production safely.", body: "x".repeat(4000) }),
    skill({ name: "legacy", description: "An old helper nobody calls.", body: "y".repeat(800) }),
    skill({ name: "off", description: "Disabled one.", enabled: false }),
  ];
  const report = analyzeSkills(skills, usage, NOW);
  const deploy = report.skills.find((entry) => entry.name === "deploy")!;
  assert.equal(deploy.uses, 3);
  assert.equal(deploy.recentUses, 2, "only the uses inside the window count as recent");
  assert.equal(deploy.listingTokens, Math.ceil("deploy: Ship a release to production safely.".length / 4));
  assert.equal(deploy.loadTokens, 1000);
  assert.equal(report.skills.find((entry) => entry.name === "legacy")!.loadTokens, 200);
  assert.equal(report.skills.find((entry) => entry.name === "off")!.loadTokens, 0);
  assert.deepEqual(report.unused.map((entry) => entry.skill.name), ["legacy"], "an enabled skill never used after 30 days of counting");
  const legacy = report.skills.find((entry) => entry.name === "legacy")!;
  assert.equal(report.cost.unusedListingTokens, legacy.listingTokens);
  assert.equal(report.cost.enabledListingTokens, deploy.listingTokens + legacy.listingTokens, "disabled skills cost nothing");
});

test("a usage file from before recent uses were kept still parses", () => {
  const parsed = parseSkillUsageFile({ version: 1, since: NOW, skills: { "/a/SKILL.md": { name: "a", count: 4, lastUsedAt: NOW - DAY } } }, NOW);
  assert.deepEqual(parsed.skills["/a/SKILL.md"], { name: "a", count: 4, lastUsedAt: NOW - DAY });
  const report = analyzeSkills([skill({ name: "a", path: "/a/SKILL.md" })], parsed, NOW);
  assert.equal(report.skills[0]!.recentUses, 0);
});
