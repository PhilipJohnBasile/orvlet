// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3495 guard: heavy Settings leaf sections must load through
// lazySettingsSections.tsx (React.lazy + Suspense), not as static imports of
// SettingsPage. See specs/settings-lazy-groups-row3495.md.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const LAZY_SECTIONS = [
  "ModelComparisonsSection",
  "DecisionPlaygroundSection",
  "KnowledgeSection",
  "CodeMapSection",
  "BrowserSettingsSection",
  "ComputerUseSection",
  "EvaluationsSection",
  "VoiceSection",
  "RemoteControlSection",
  "MessagingChannelsSection",
  "SidecarsSection",
  "ConnectorsSection",
  "MemorySettingsSection",
  "AuditLogSection",
  "WorkspaceFileSearchSection",
  // Batch 2
  "SubagentsSection",
  "PluginsSection",
  "ModelLibrarySection",
  "HooksSection",
  "LocalModelsSection",
  "AutoTuneLabSection",
  "CodingAgentsSection",
  "InstructionsRulesSection",
  "GitSettingsSection",
  "EnvironmentsSection",
  "ModelProviderSection",
  "PrivacyNetworkSection",
  "SecretsSection",
  "WebSearchSection",
  "ShortcutSettingsSection",
  // Batch 3
  "DataStorageSection",
  "DiagnosticsSection",
  "ExtensionsSection",
  "McpAppsSection",
  "EngineApiSection",
  "WeightSpaceSection",
  "DotSection",
  "InsightsSection",
  "SetupShareSection",
  "AdvancedSection",
  "ExperimentalSection",
  "MediaSection",
  "AppCliSection",
  "LearnedShortcutsSection",
  "CommandSandboxSection",
  // Batch 4
  "AgentBehaviorSection",
  "PersonalizationSection",
  "WorkspaceDependenciesSection",
  "ProjectFoldersSection",
  "FilesFolderSection",
  "WhatsNewSection",
  "CommandLineSection",
  "AgentsOverviewSection",
  "SkillCuratorCard",
  "MigrationSection",
  "SourceControlAccountsSection",
  "FolderTrustSettingsCard",
  "SecurityHookCard",
  "AutoFormatSettingsCard",
  "GitCheckpointSettingsCard",
  // Batch 5 (final section-like imports)
  "WorkspaceLookasideSettingsGroup",
  "UsageStatsSection",
  "BackgroundTerminalsGroup",
  "TerminalRuntimeSettingsGroup",
  "TerminalReplaySettingsGroup",
  "TerminalWorkbenchSettingsGroup",
  "TerminalShellProfilesSettings",
] as const;

test("row 3495: SettingsPage imports the lazy batch from lazySettingsSections, not statically", () => {
  const page = readFileSync(resolve(import.meta.dirname, "../src/SettingsPage.tsx"), "utf8");
  assert.match(page, /from "@\/settings\/lazySettingsSections\.js"/u);
  for (const name of LAZY_SECTIONS) {
    assert.doesNotMatch(
      page,
      new RegExp(`import \\{ ${name} \\} from "@\\/settings\\/[^\n]*${name}\\.js"`, "u"),
      `${name} must not be a static import in SettingsPage`,
    );
  }
});

test("row 3495: every lazy-batch section is wrapped with lazy() and Suspense", () => {
  const lazy = readFileSync(resolve(import.meta.dirname, "../src/settings/lazySettingsSections.tsx"), "utf8");
  for (const name of LAZY_SECTIONS) {
    assert.match(lazy, new RegExp(`const Loaded${name} = lazy\\(`, "u"), `${name} must use lazy()`);
    assert.match(lazy, new RegExp(`export function ${name}\\(`, "u"), `${name} must be exported as a wrapper`);
  }
  assert.match(lazy, /<Suspense fallback=\{null\}>/u);
});
