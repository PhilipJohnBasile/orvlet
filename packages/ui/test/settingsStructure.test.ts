import assert from "node:assert/strict";
import test from "node:test";
import {
  createSettingsPageConfig,
  resolveSettingsSectionForPlatform,
} from "../src/settings/settingsPageConfig.js";
import { resolveSettingsSection } from "../src/lib/settingsNavigation.js";
import { joinHostPath, resolveDataRootPath } from "../src/settings/DataStorageSection.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;

function sectionMap(isDesktop: boolean) {
  const { settingsSectionGroups } = createSettingsPageConfig({
    isDesktop,
    isMacDesktop: isDesktop,
  });
  return Object.fromEntries(
    settingsSectionGroups.map((group) => [group.id, group.sections.map((section) => section.id)]),
  );
}

test("settings navigation follows specs/settings-structure.md on the Mac desktop", () => {
  const map = sectionMap(true);
  // Seven short groups keep the sidebar scannable; their order is the sidebar order.
  assert.deepEqual(Object.keys(map), [
    "basics",
    "workspace",
    "models",
    "agentCapabilities",
    "tools",
    "connections",
    "dataAndStats",
  ]);
  assert.deepEqual(map.basics, [
    "general",
    "appearance",
    "personalization",
    "shortcuts",
    // On-device dictation (specs/voice-input.md).
    "voice",
    "privacy",
    // Flat searchable expert-features page (specs/ui-redesign.md, row P0-3).
    "advanced",
  ]);
  assert.deepEqual(map.workspace, [
    "terminal",
    "workspaceDependencies",
    // Worktrees and commit/pull request instructions (specs/worktrees.md, specs/commit-and-pr-instructions.md).
    "git",
    // Additional folders of a project (specs/multi-folder-projects.md), before Environments.
    "projectFolders",
    // The folder generated files land in (specs/files-folder.md).
    "filesFolder",
    "environments",
  ]);
  assert.deepEqual(map.models, [
    "modelProvider",
    "localModels",
    // Models on this Mac, Hugging Face search and downloads (specs/orvlet-engine.md).
    "modelLibrary",
    "modelEngine",
    "autoTune",
    "modelMedia",
    "modelLab",
    // Weight-Space Programming (specs/weight-space-workspace-row3016.md).
    "weightSpace",
    "engineApi",
    // Compare models follows Evaluations (specs/model-comparisons.md).
    "evaluations",
    "modelComparisons",
    // Typed-decision playground (specs/decision-playground.md).
    "decisionPlayground",
    // Media creation jobs and video projects for the active project (specs/media-creation-jobs.md).
    "media",
  ]);
  assert.deepEqual(map.agentCapabilities, [
    "memory",
    "dot",
    "knowledge",
    "codeMap",
    // Repository wiki, Insights and Share my setup (specs/repo-wiki.md, specs/task-history-insights.md,
    // specs/share-my-setup.md).
    "repoWiki",
    "insights",
    "shareSetup",
    "instructionsRules",
    "subagents",
    "agentBehavior",
    "codingAgents",
    // Visible again for the pull request and trigger settings (specs/automation-triggers.md).
    "automations",
    // Audit log follows Command sandbox (specs/audit-log.md).
    "commandSandbox",
    "auditLog",
    "experimental",
  ]);
  assert.deepEqual(map.tools, [
    "browser",
    // Web search backend for models without built-in search (specs/web-search.md).
    "webSearch",
    "computerUse",
    "plugin",
    // Apple data connectors follow MCP (specs/apple-connectors.md).
    "mcp",
    "connectors",
    "mcpApps",
    "skill",
    "commands",
    // Extensions follow Hooks (specs/extensions.md).
    "hooks",
    "extensions",
    // Agent-native CLI generation (specs/app-cli-generation.md).
    "appCli",
  ]);
  assert.deepEqual(map.connections, [
    // Remote control from a phone or another browser (specs/remote-control.md).
    "remoteControl",
    // The user's own Telegram, Slack or Discord bot (specs/messaging-channels.md).
    "messagingChannels",
    // Programs the user added that Main supervises (specs/sidecars.md).
    "sidecars",
  ]);
  assert.deepEqual(map.dataAndStats, [
    "dataStorage",
    "migration",
    "workspaceFileSearch",
    "usage",
    "diagnostics",
    // Version, build and bundled release notes (specs/whats-new.md).
    "whatsNew",
    // 1Password references (specs/secret-providers.md).
    "secrets",
  ]);
  assert.equal(messages["settings.extensions.title"], "Extensions");
  assert.equal(messages["settings.modelComparisons.title"], "Compare models");
  assert.equal(messages["settings.media.title"], "Media");
  assert.equal(messages["settings.appCli.title"], "App CLI");
  assert.equal(messages["settings.experimental.title"], "Experimental");
  assert.equal(messages["settings.auditLog.title"], "Audit log");
});

test("desktop-only sections are hidden outside the desktop host", () => {
  const map = sectionMap(false);
  assert.ok(!map.dataAndStats?.includes("diagnostics"));
  assert.ok(!map.dataAndStats?.includes("whatsNew"));
  assert.ok(!map.tools?.includes("computerUse"));
  assert.ok(!map.basics?.includes("voice"));
  // Every section of Connections is desktop-only, so the group itself is hidden.
  assert.equal(map.connections, undefined);
  assert.ok(!map.models?.includes("modelLibrary"));
  assert.ok(map.workspace?.includes("workspaceDependencies"));
  assert.ok(!map.tools?.includes("connectors"));
  assert.equal(resolveSettingsSectionForPlatform("diagnostics", []), "general");
});

test("workspace file search is reachable and hidden legacy ids still resolve", () => {
  assert.equal(resolveSettingsSection("workspaceFileSearch"), "workspaceFileSearch");
  assert.equal(resolveSettingsSection("workspaceDependencies"), "workspaceDependencies");
  assert.equal(resolveSettingsSection("plugins"), "plugin");
  assert.equal(resolveSettingsSection("automations"), "automations");
});

test("every visible settings section and group has English copy", () => {
  const { settingsSectionGroups, settingsSections } = createSettingsPageConfig({
    isDesktop: true,
  });
  for (const id of [
    ...settingsSectionGroups.map((group) => group.titleId),
    ...settingsSections.map((section) => section.titleId),
  ]) {
    assert.equal(typeof messages[id], "string", id);
  }
  assert.equal(messages["settings.nativeSearchEnhancements"], "Fast file search (ripgrep)");
  assert.equal(messages["settings.workspaceDependencies.title"], "Workspace dependencies");
  assert.match(messages["settings.privacy.noTelemetry"] ?? "", /no telemetry/);
});

test("data and log folders are derived from the stored base folder", () => {
  assert.equal(
    resolveDataRootPath({ dataBaseDir: "", defaultHomeDir: "/Users/a", hostPlatform: "darwin" }),
    "/Users/a/.orvlet",
  );
  assert.equal(
    resolveDataRootPath({ dataBaseDir: "/Volumes/Data/", defaultHomeDir: "/Users/a", hostPlatform: "darwin" }),
    "/Volumes/Data/.orvlet",
  );
  assert.equal(joinHostPath("darwin", "/Users/a/.orvlet", "v2", "logs"), "/Users/a/.orvlet/v2/logs");
});
