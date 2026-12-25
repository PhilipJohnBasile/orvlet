// Run with: pnpm exec tsx --test packages/services/test/onboardingGuide.appUiRefresh.test.ts
// specs/app-ui-refresh-2026-10.md §11 (ledger row 1853, extends Share my setup row 1654): the team
// onboarding guide is written from the project's own setup and usage, redacted, shown before it is
// saved, and saved as Markdown only to the path the user chose, never over an existing file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildOnboardingGuide, extractConventions, writeOnboardingGuide } from "../src/setup-share/onboardingGuide.ts";
import { createSetupShareService } from "../src/setup-share/setupShareService.ts";

const API_KEY = "sk-live-0123456789abcdefghijklmnopqrstuv";

test("conventions come from the instructions' bullets and opening sentences", () => {
  const found = extractConventions(
    "# Rules\n\nAlways run the tests before you commit anything.\n\n- Use pnpm, never npm\n- Keep functions small\n```\n- not code\n```\n",
  );
  assert.ok(found.includes("Use pnpm, never npm"));
  assert.ok(found.includes("Keep functions small"));
  assert.ok(found.includes("Always run the tests before you commit anything."));
  assert.deepEqual(extractConventions(undefined), []);
  assert.deepEqual(extractConventions(""), []);
});

test("the guide names frequent commands, skills, workflows, conventions and setup, and removes secrets", () => {
  const guide = buildOnboardingGuide({
    projectName: "payments",
    instructions: `- Run pnpm test before pushing\n- Token is ${API_KEY}\n`,
    skills: [{ name: "release-notes", description: "Draft release notes" }],
    workflows: [{ name: "nightly-check", description: "Run the checks" }],
    mcpServers: ["search"],
    hookEvents: ["PostToolUse", "PostToolUse"],
    permissionRuleCounts: { allow: 2, ask: 1, deny: 3 },
    usage: {
      tasksAnalysed: 14,
      commands: [{ command: "pnpm test", runs: 41 }, { command: "git status", runs: 22 }],
      tools: [{ tool: "Edit", calls: 120 }],
    },
  });
  const text = guide.markdown;
  assert.match(text, /^# Getting started in payments/u);
  assert.match(text, /## Commands used most[\s\S]*`pnpm test` \(41\)[\s\S]*`git status` \(22\)/u);
  assert.match(text, /From 14 recent tasks/u);
  assert.match(text, /## Skills[\s\S]*\*\*release-notes\*\*: Draft release notes/u);
  assert.match(text, /## Saved workflows[\s\S]*\*\*nightly-check\*\*: Run the checks/u);
  assert.match(text, /## Conventions[\s\S]*Run pnpm test before pushing/u);
  assert.match(text, /## MCP servers[\s\S]*- search/u);
  assert.match(text, /Commands run automatically on: PostToolUse\./u);
  assert.match(text, /2 allow, 1 ask and 3 deny rules/u);
  assert.match(text, /## First steps/u);
  assert.doesNotMatch(text, new RegExp(API_KEY, "u"));
  assert.ok(guide.redactions >= 1);
  assert.ok(guide.basedOn.includes("14 saved tasks"));
});

test("a project with nothing set up still gets a short outline", () => {
  const guide = buildOnboardingGuide({ projectName: "empty" });
  assert.match(guide.markdown, /# Getting started in empty/u);
  assert.match(guide.markdown, /## First steps/u);
  assert.doesNotMatch(guide.markdown, /## Skills|## Commands used most/u);
  assert.deepEqual(guide.basedOn, []);
});

async function fixture(t: test.TestContext) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-onboarding-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "payments");
  await mkdir(join(project, ".orvlet"), { recursive: true });
  await writeFile(join(project, "AGENTS.md"), "- Run pnpm test before every commit\n- Prefer small pull requests\n");
  await writeFile(join(project, ".orvlet", "config.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo" }] }] } }));
  const calls: string[] = [];
  const service = createSetupShareService({
    home: () => join(base, "home"),
    listSkills: async () => [{ id: "u:a", name: "release-notes", description: "Draft notes", body: "", path: "/x/SKILL.md", scope: "user", enabled: true }] as never,
    listMcpServers: async () => [{ source: "orvlet", scope: "user", name: "search", config: { command: "npx", env: { SEARCH_API_KEY: API_KEY } } }] as never,
    getPermissionRules: async () => ({ allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }], ask: [], deny: [] }),
    listWorkflows: async () => [{ name: "nightly", description: "Nightly checks" }],
    getUsage: async () => {
      calls.push("usage");
      return { tasksAnalysed: 5, commands: [{ command: "pnpm lint", runs: 9 }], tools: [{ tool: "Bash", calls: 30 }] };
    },
  });
  return { base, project, service, calls };
}

test("the Host builds the guide from the project's own setup and usage and writes nothing", async (t) => {
  const { base, project, service, calls } = await fixture(t);
  const guide = await service.buildOnboardingGuide({ workspacePath: project });
  assert.deepEqual(calls, ["usage"]);
  assert.match(guide.markdown, /# Getting started in payments/u);
  assert.match(guide.markdown, /`pnpm lint` \(9\)/u);
  assert.match(guide.markdown, /Prefer small pull requests/u);
  assert.match(guide.markdown, /release-notes/u);
  assert.match(guide.markdown, /nightly/u);
  assert.match(guide.markdown, /- search/u);
  assert.match(guide.markdown, /PreToolUse/u);
  assert.doesNotMatch(guide.markdown, new RegExp(API_KEY, "u"));
  assert.deepEqual(await readdir(base), ["payments"], "building the guide writes no file");
});

test("a failing usage read still gives a guide from the setup", async (t) => {
  const { project } = await fixture(t);
  const service = createSetupShareService({
    home: () => join(project, "home"),
    listSkills: async () => [],
    listMcpServers: async () => [],
    getPermissionRules: async () => null,
    getUsage: async () => {
      throw new Error("history unavailable");
    },
  });
  const guide = await service.buildOnboardingGuide({ workspacePath: project });
  assert.match(guide.markdown, /Prefer small pull requests/u);
  assert.doesNotMatch(guide.markdown, /Commands used most/u);
});

test("saving writes the reviewed Markdown to the chosen file, never over an existing one", async (t) => {
  const { base, service } = await fixture(t);
  const destination = join(base, "out", "guide");
  const edited = `# Edited by the user\n\nA token ${API_KEY} slipped in.\n`;
  const { path } = await service.writeOnboardingGuide({ markdown: edited, destination });
  assert.equal(path, `${destination}.md`);
  const written = await readFile(path, "utf8");
  assert.match(written, /# Edited by the user/u);
  assert.doesNotMatch(written, new RegExp(API_KEY, "u"), "the saved text passes redaction again");
  await assert.rejects(() => writeOnboardingGuide({ markdown: "x", destination: path }), /already exists/u);
  await assert.rejects(() => writeOnboardingGuide({ markdown: "x", destination: "relative.md" }), /Choose a file/u);
  await assert.rejects(() => writeOnboardingGuide({ markdown: "   ", destination: join(base, "blank.md") }), /empty/u);
  assert.equal(await readFile(path, "utf8"), written, "the first file is untouched");
});
