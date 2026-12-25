// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/slash-menu-skills-plugins.test.ts
// The composer's `/` menu (SlashCommandPlugin) lists built-in commands, the project's custom
// commands and the commands of bundled plugins from the agent's catalog (listProtocolSlashCommands),
// and the skills the Host's skills service discovers (project skills and plugin skills), through the
// same builders, source filter and query filter the plugin uses; the rendered panel shows the
// Commands and Skills sections. HOME is a temporary directory, so no real user files are read.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-slash-menu-")));
const previousHome = process.env.HOME;
process.env.HOME = home;
process.env.ORVLET_DATA_BASE_DIR = home;

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("the / menu lists built-in, custom and plugin commands and project and plugin skills", async () => {
  try {
    const workspace = join(home, "project");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await mkdir(join(workspace, ".orvlet", "commands"), { recursive: true });
    await writeFile(
      join(workspace, ".orvlet", "commands", "review-pr.md"),
      "---\ndescription: Review the open pull request\nargument-hint: <number>\n---\nReview pull request $ARGUMENTS.\n",
    );
    await mkdir(join(workspace, ".orvlet", "skills", "release-notes"), { recursive: true });
    await writeFile(
      join(workspace, ".orvlet", "skills", "release-notes", "SKILL.md"),
      "---\nname: release-notes\ndescription: Write release notes from the changelog\n---\nUse the changelog.\n",
    );

    // Bundled plugins are seeded from `packages/*-plugin` next to the agent's entry point; from
    // source that is the CLI workspace, as when the agent runs there. Only a development runtime
    // resolves them from the working directory (specs/standalone-desktop.md, "Agent and helper
    // discovery"), so the source run declares one, as the development launchers do.
    const previousCwd = process.cwd();
    const previousRuntimeEnv = process.env.ORVLET_RUNTIME_ENV;
    process.env.ORVLET_RUNTIME_ENV = "development";
    process.chdir(join(previousCwd, "apps", "orvlet-cli"));
    after(() => {
      process.chdir(previousCwd);
      if (previousRuntimeEnv === undefined) delete process.env.ORVLET_RUNTIME_ENV;
      else process.env.ORVLET_RUNTIME_ENV = previousRuntimeEnv;
    });
    const { setDataBaseDir } = await import("../packages/services/src/paths.ts");
    setDataBaseDir(home);
    const { listProtocolSlashCommands } = await import("../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/slash-commands.ts");
    const env = { ...process.env, HOME: home };
    const commands = await listProtocolSlashCommands({ workingDirectory: workspace, env, dynamicWorkflowEnabled: true });
    const byName = new Map(commands.map((command) => [command.name, command]));
    for (const builtin of ["init", "goal", "compact", "help", "dwf", "rewind", "skill", "effort", "mode"]) assert.ok(byName.has(builtin), `built-in /${builtin}`);
    assert.deepEqual(
      { ...byName.get("review-pr") },
      { description: "Review the open pull request", inputHint: "/review-pr <number>", name: "review-pr", source: "custom" },
    );
    // The bundled orvlet-guide plugin's commands, pinned after /goal.
    const names = commands.map((command) => command.name);
    const goal = names.indexOf("goal");
    assert.deepEqual(names.slice(goal + 1, goal + 4), ["workflow", "teamwork", "research"], names.join(","));
    const withoutWorkflows = (await listProtocolSlashCommands({ workingDirectory: workspace, env, dynamicWorkflowEnabled: false })).map((command) => command.name);
    assert.ok(!withoutWorkflows.includes("workflow") && !withoutWorkflows.includes("research"), "workflow commands leave with the setting");
    assert.ok(withoutWorkflows.includes("review-pr"));

    const { createSkillsService } = await import("../packages/services/src/skills/skillsService.ts");
    const source = join(workspace, ".agents", "skills", "check-receipts", "SKILL.md");
    await mkdir(join(workspace, ".agents", "skills", "check-receipts"), { recursive: true });
    const skillText = "---\nname: check-receipts\ndescription: Review verification receipts\n---\nRead the receipt.\n";
    await writeFile(source, skillText);
    // Upgrades and downgrades leave old caches on disk. Neither path is the Guide selected by
    // the agent that just seeded the official catalog for this workspace.
    const guideCache = join(home, ".orvlet/cli/plugins/cache/orvlet-plugins-official/orvlet-guide");
    for (const version of ["0.0.1", "999.0.0"]) {
      const stale = join(guideCache, version);
      await mkdir(join(stale, ".orvlet-plugin"), { recursive: true });
      await writeFile(join(stale, ".orvlet-plugin/plugin.json"), JSON.stringify({ name: "orvlet-guide", version }));
      await mkdir(join(stale, "skills/stale-only"), { recursive: true });
      await writeFile(join(stale, "skills/stale-only/SKILL.md"), "---\nname: stale-only\ndescription: Old guide\n---\nOld guide\n");
    }
    const service = createSkillsService();
    const { skills } = await service.list({ workspacePath: workspace });
    const discovered = skills.find(({ path, scope }) => path === source && scope === "workspace");
    assert.ok(discovered, "the copy source is a discovered project skill");
    const copied = await service.copyToCommon({ workspacePath: workspace, skillId: discovered.id });
    assert.equal(copied.newPath, join(workspace, ".orvlet", "skills", "check-receipts", "SKILL.md"));
    assert.equal(await readFile(copied.newPath, "utf8"), skillText);
    assert.equal(await readFile(source, "utf8"), skillText);
    const skillNames = skills.map((skill) => skill.name);
    assert.ok(skillNames.includes("release-notes"), skillNames.join(","));
    const pluginSkills = skills.filter((skill) => skill.scope === "plugin");
    assert.ok(pluginSkills.length > 0, "bundled plugin skills are discovered");
    const creator = pluginSkills.find((skill) => skill.name === "skill-creator" && skill.enabled);
    const guideManifest = JSON.parse(await readFile("packages/orvlet-guide-plugin/.orvlet-plugin/plugin.json", "utf8"));
    assert.equal(creator?.path, join(guideCache, guideManifest.version, "skills/skill-creator/SKILL.md"));
    assert.ok(!pluginSkills.some((skill) => skill.name === "stale-only"), "superseded Guide caches do not contribute skills");

    const { buildSkillSuggestions, buildSlashSuggestions } = await import("../packages/ui/src/slashCommandHelpers.ts");
    const { filterSkillsForProvider } = await import("../packages/ui/src/lib/skillSourceFilter.ts");
    const { filterPromptInputSuggestions } = await import("../packages/ui/src/lib/promptInputTriggers.ts");
    const commandSuggestions = buildSlashSuggestions(commands);
    const skillSuggestions = buildSkillSuggestions(filterSkillsForProvider(skills, "orvlet" as never).filter((skill) => skill.enabled));
    const reviewSuggestion = commandSuggestions.find((item) => item.value === "review-pr");
    assert.deepEqual(reviewSuggestion && { label: reviewSuggestion.label, description: reviewSuggestion.description }, {
      label: "/review-pr <number>",
      description: "Review the open pull request",
    });
    assert.ok(commandSuggestions.some((item) => item.value === "research"), "a plugin command is offered");
    const releaseSkill = skillSuggestions.find((item) => item.value === "release-notes");
    assert.equal(releaseSkill?.label, "$release-notes");
    const pluginSkillSuggestion = skillSuggestions.find((item) => pluginSkills.some((skill) => skill.name === item.value));
    assert.ok(pluginSkillSuggestion, "a plugin skill is offered");
    assert.deepEqual(filterPromptInputSuggestions(commandSuggestions, "review").map((item) => item.value)[0], "review-pr");
    assert.deepEqual(filterPromptInputSuggestions(skillSuggestions, "release").map((item) => item.value)[0], "release-notes");

    // The rendered panel.
    const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
    const prior = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const name of GLOBALS) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value:
          name === "IS_REACT_ACT_ENVIRONMENT"
            ? true
            : name === "ResizeObserver"
              ? class { observe() {} unobserve() {} disconnect() {} }
              : (dom.window as unknown as Record<string, unknown>)[name],
      });
    }
    try {
      // The virtual list measures its scroll box; give every element a size.
      Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 400 });
      dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 400, width: 400, height: 600, toJSON() {} }) as DOMRect;
      const { createRoot } = await import("react-dom/client");
      const { OrvletIntlProvider, useOrvletIntl } = await import("../packages/ui/src/i18n/IntlProvider.tsx");
      const { useSlashCommandMentionPanelSections } = await import("../packages/ui/src/slashCommandPanelSections.tsx");
      const { MentionPanel } = await import("../packages/ui/src/mentions/components/MentionPanel.tsx");
      const commandsShown = filterPromptInputSuggestions(commandSuggestions, "re");
      const skillsShown = filterPromptInputSuggestions(skillSuggestions, "re");
      function Panel() {
        const { intl } = useOrvletIntl();
        const sections = useSlashCommandMentionPanelSections(intl, commands.length, commandsShown, [], undefined, skillsShown, false, null, [], false, null);
        return createElement(MentionPanel, { title: "Commands", sections, emptyText: "", selectedIndex: 0, hasActiveQuery: true, onSelect: () => undefined, trigger: "/" });
      }
      const root = createRoot(document.getElementById("root")!);
      await act(async () => root.render(createElement(OrvletIntlProvider, null, createElement(Panel))));
      const text = document.body.textContent ?? "";
      assert.match(text, /\/review-pr/u, text.slice(0, 600));
      assert.match(text, /\$release-notes/u);
      assert.match(text, /Skills/u);
      await act(async () => root.unmount());
    } finally {
      dom.window.close();
      for (const [name, descriptor] of prior) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  } finally {
    if (previousHome !== undefined) process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
