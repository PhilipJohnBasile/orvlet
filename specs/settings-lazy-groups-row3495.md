# Settings groups load lazily (row 3495)

## Goal

`SettingsPage` renders only the active section (or the stacked sections of a
new-layout page), yet it statically imports every section module, so opening
Settings pays for all of them. Load heavy leaf sections on demand with
`React.lazy` + `Suspense`, following the existing precedents
(`LazyVisualWorkflowEditor`, `MigrationSection`'s `ConversationImportWizardSection`).

## Scope

Batch 1 converts 15 heavy, self-contained leaf sections to lazy
wrappers in `packages/ui/src/settings/lazySettingsSections.tsx`:

`ModelComparisonsSection`, `DecisionPlaygroundSection`, `KnowledgeSection`,
`CodeMapSection`, `BrowserSettingsSection`, `ComputerUseSection`,
`EvaluationsSection`, `VoiceSection`, `RemoteControlSection`,
`MessagingChannelsSection`, `SidecarsSection`, `ConnectorsSection`,
`MemorySettingsSection`, `AuditLogSection`, `WorkspaceFileSearchSection`.

Batch 2 adds 15 more: `SubagentsSection`, `PluginsSection`,
`ModelLibrarySection`, `HooksSection`, `LocalModelsSection`,
`AutoTuneLabSection`, `CodingAgentsSection`, `InstructionsRulesSection`,
`GitSettingsSection`, `EnvironmentsSection`, `ModelProviderSection`,
`PrivacyNetworkSection`, `SecretsSection`, `WebSearchSection`,
`ShortcutSettingsSection`.

Batch 3 adds 15 more: `DataStorageSection`, `DiagnosticsSection`,
`ExtensionsSection`, `McpAppsSection`, `EngineApiSection`,
`WeightSpaceSection`, `DotSection`, `InsightsSection`, `SetupShareSection`,
`AdvancedSection`, `ExperimentalSection`, `MediaSection`, `AppCliSection`,
`LearnedShortcutsSection`, `CommandSandboxSection`.

Batch 4 adds 15 more: `AgentBehaviorSection`, `PersonalizationSection`,
`WorkspaceDependenciesSection`, `ProjectFoldersSection`, `FilesFolderSection`,
`WhatsNewSection`, `CommandLineSection`, `AgentsOverviewSection`,
`SkillCuratorCard`, `MigrationSection`, `SourceControlAccountsSection`,
`FolderTrustSettingsCard`, `SecurityHookCard`, `AutoFormatSettingsCard`,
`GitCheckpointSettingsCard`.

Batch 5 (final section-like imports) adds 7 more: `WorkspaceLookasideSettingsGroup`,
`UsageStatsSection`, `BackgroundTerminalsGroup`, `TerminalRuntimeSettingsGroup`,
`TerminalReplaySettingsGroup`, `TerminalWorkbenchSettingsGroup`,
`TerminalShellProfilesSettings`. After batch 5, `SettingsPage` statically imports
no section modules; only shell chrome (`AppearanceSectionContent`,
`settingsPageHelpers` contents, index/header components) remains static.

Each wrapper is typed with `ComponentProps<typeof Impl>` so props, call sites
in `SettingsPage.renderSectionBody`, and behaviour are unchanged. Sections
that stay static in this slice (shell, navigation, search, index, and the
remaining section modules) are converted only in later slices, one batch at a
time, with the same verification gate.

## Invariants

- No section is rendered before its chunk loads; the `Suspense` fallback is
  `null` (precedent: `LazyVisualWorkflowEditor`), so no focusable placeholder
  steals keyboard focus and the section heading / sidebar remain usable while
  the chunk loads.
- Cross-group search and deep links are unaffected: they resolve section ids
  and set `activeSection`; loading happens after selection, not before.
- Saved data, navigation, and command aliases are untouched — this is a
  module-loading change only.
- Sections also used outside `SettingsPage` (e.g. `RemoteControlSection` in
  `RemoteSheet`) keep their direct imports there; only the `SettingsPage`
  import becomes lazy.

## Verification

- `pnpm typecheck`, `pnpm lint` (oxlint on changed files), `pnpm architecture:check`.
- Existing Settings tests: `settingsStructure`, `settingsPageIndexLabel`,
  `settingsModelsLayoutOverflow`, `settingsUnreadableBannerAndEssentials`.
- Guard test `packages/ui/test/settingsLazyGroups.row3495.test.ts` asserts the
  sections are no longer statically imported by `SettingsPage.tsx` and are
  each wrapped with `lazy(` in `lazySettingsSections.tsx`.

## Completion (2026-12-20)

All five batches are committed (67 lazy wrappers in
`lazySettingsSections.tsx`); `SettingsPage.tsx` statically imports no section
modules. The navigation retains seven groups (`basics`, `workspace`,
`models`, `agentCapabilities`, `tools`, `connections`, `dataAndStats`), within
the twelve-group limit. Verified by re-running the guard test plus the four
Settings suites above: 19 tests, 19 pass, 0 fail. Live Electron verification
(first paint, keyboard focus after load) remains open until the real app lane
runs.
