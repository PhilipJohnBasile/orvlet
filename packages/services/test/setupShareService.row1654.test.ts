// Run with: pnpm exec tsx --test packages/services/test/setupShareService.row1654.test.ts
// Row 1654 (specs/share-my-setup.md, "Host and Settings"): the Host lists what can be shared without
// contents, the plan it returns to the renderer never carries a secret value, the export is written
// into the chosen folder, and the shared rules read back. The UI merge of reviewed rules is checked
// with the rules editor's own shapes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSetupShareService } from "../src/setup-share/setupShareService.ts";
import { mergeSharedRules, parseSharedRule } from "../../ui/src/settings/setupShareRules.ts";

const API_KEY = "sk-live-0123456789abcdefghijklmnopqrstuv";

async function fixture(t: test.TestContext) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-setup-share-host-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const project = join(base, "project");
  const skillDir = join(home, ".orvlet", "skills", "release-notes");
  await mkdir(skillDir, { recursive: true });
  await mkdir(join(project, ".orvlet"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes\n---\nUse git log.\n");
  await writeFile(join(skillDir, "template.md"), "## Changes\n");
  await writeFile(join(project, "AGENTS.md"), "Run the tests before every commit.\n");
  await writeFile(join(home, ".orvlet", "cli", "config.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "pnpm lint" }] }] } }));
  const service = createSetupShareService({
    home: () => home,
    listSkills: async () => [
      { id: "user:release-notes", name: "release-notes", description: "", body: "", path: join(skillDir, "SKILL.md"), scope: "user", enabled: true },
      { id: "plugin:other", name: "other", description: "", body: "", path: "/nowhere/SKILL.md", scope: "plugin", enabled: true },
    ] as never,
    listMcpServers: async () => [{ source: "orvlet", scope: "user", name: "search", config: { command: "npx", args: ["search-mcp"], env: { SEARCH_API_KEY: API_KEY } } }] as never,
    getPermissionRules: async () => ({ allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }], ask: [], deny: [{ toolName: "Bash", ruleContent: "rm -rf:*" }] }),
  });
  return { base, project, service };
}

test("items are named without contents; plugin skills are not offered", async (t) => {
  const { project, service } = await fixture(t);
  const items = await service.listItems({ workspacePath: project });
  assert.deepEqual(items.map((item) => item.id), ["instructions:project", "skill:user:release-notes", "mcp:user:search", "hooks:user", "rules:project"]);
  assert.doesNotMatch(JSON.stringify(items), new RegExp(API_KEY, "u"));
});

test("the Host plan carries no secret value and the export folder is written", async (t) => {
  const { base, project, service } = await fixture(t);
  const itemIds = ["instructions:project", "skill:user:release-notes", "mcp:user:search", "hooks:user", "rules:project"];
  const plan = await service.plan({ workspacePath: project, itemIds, name: "team-setup" });
  const serialized = JSON.stringify(plan);
  assert.doesNotMatch(serialized, new RegExp(API_KEY, "u"));
  assert.match(serialized, /ORVLET_SETUP_SEARCH_SEARCH_API_KEY/u);
  const paths = plan.files.map((file) => file.path);
  for (const path of [".mcp.json", "hooks/hooks.json", "skills/release-notes/SKILL.md", "skills/release-notes/template.md", "setup/permission-rules.json"]) {
    assert.ok(paths.includes(path), path);
  }
  const destination = join(base, "out");
  await mkdir(destination);
  const { folder } = await service.write({ workspacePath: project, itemIds, name: "team-setup", destination });
  assert.equal(folder, join(destination, "team-setup-setup"));
  assert.doesNotMatch(await readFile(join(folder, ".mcp.json"), "utf8"), new RegExp(API_KEY, "u"));
  assert.deepEqual(await service.readSharedRules({ pluginRoot: folder }), { version: 1, allow: ["Bash(pnpm test:*)"], ask: [], deny: ["Bash(rm -rf:*)"] });
  await assert.rejects(() => service.write({ workspacePath: project, itemIds, name: "team-setup", destination: "" }), /Choose a folder/u);
});

test("reviewed shared rules merge into the project's rules without duplicates", () => {
  assert.deepEqual(parseSharedRule("Bash(pnpm test:*)"), { toolName: "Bash", ruleContent: "pnpm test:*" });
  assert.deepEqual(parseSharedRule("WebSearch"), { toolName: "WebSearch" });
  assert.equal(parseSharedRule("  "), null);
  const merged = mergeSharedRules(
    { allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }], ask: [], deny: [] },
    [
      { behavior: "allow", rule: { toolName: "Bash", ruleContent: "pnpm test:*" } },
      { behavior: "deny", rule: { toolName: "Bash", ruleContent: "rm -rf:*" } },
    ],
  );
  assert.equal(merged.allow.length, 1);
  assert.deepEqual(merged.deny, [{ toolName: "Bash", ruleContent: "rm -rf:*", reason: "Added from a shared setup" }]);
});
