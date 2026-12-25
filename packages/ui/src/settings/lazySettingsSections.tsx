/* oxlint-disable eslint(max-lines) */
// Lazy wrappers for heavy Settings leaf sections (specs/settings-lazy-groups-row3495.md,
// row 3495). SettingsPage renders only the active section, so each of these modules is
// loaded on first render of its section instead of with the Settings shell. Call sites
// and props are unchanged; the Suspense fallback is null (precedent:
// LazyVisualWorkflowEditor) so no placeholder steals keyboard focus while loading.
import { Suspense, lazy, type ComponentProps } from "react";
import type { ModelComparisonsSection as ModelComparisonsSectionImpl } from "@/settings/model-comparisons/ModelComparisonsSection.js";
import type { DecisionPlaygroundSection as DecisionPlaygroundSectionImpl } from "@/settings/decision-playground/DecisionPlaygroundSection.js";
import type { KnowledgeSection as KnowledgeSectionImpl } from "@/settings/knowledge/KnowledgeSection.js";
import type { CodeMapSection as CodeMapSectionImpl } from "@/settings/code-map/CodeMapSection.js";
import type { BrowserSettingsSection as BrowserSettingsSectionImpl } from "@/settings/BrowserSettingsSection.js";
import type { ComputerUseSection as ComputerUseSectionImpl } from "@/settings/ComputerUseSection.js";
import type { EvaluationsSection as EvaluationsSectionImpl } from "@/settings/EvaluationsSection.js";
import type { ConnectorsSection as ConnectorsSectionImpl } from "@/settings/ConnectorsSection.js";
import type { MemorySettingsSection as MemorySettingsSectionImpl } from "@/settings/MemorySettingsSection.js";
import type { AuditLogSection as AuditLogSectionImpl } from "@/settings/AuditLogSection.js";
import type { WorkspaceFileSearchSection as WorkspaceFileSearchSectionImpl } from "@/settings/WorkspaceFileSearchSection.js";

const LoadedModelComparisonsSection = lazy(() =>
  import("@/settings/model-comparisons/ModelComparisonsSection.js").then((module) => ({
    default: module.ModelComparisonsSection,
  })),
);
const LoadedDecisionPlaygroundSection = lazy(() =>
  import("@/settings/decision-playground/DecisionPlaygroundSection.js").then((module) => ({
    default: module.DecisionPlaygroundSection,
  })),
);
const LoadedKnowledgeSection = lazy(() =>
  import("@/settings/knowledge/KnowledgeSection.js").then((module) => ({
    default: module.KnowledgeSection,
  })),
);
const LoadedCodeMapSection = lazy(() =>
  import("@/settings/code-map/CodeMapSection.js").then((module) => ({
    default: module.CodeMapSection,
  })),
);
const LoadedBrowserSettingsSection = lazy(() =>
  import("@/settings/BrowserSettingsSection.js").then((module) => ({
    default: module.BrowserSettingsSection,
  })),
);
const LoadedComputerUseSection = lazy(() =>
  import("@/settings/ComputerUseSection.js").then((module) => ({
    default: module.ComputerUseSection,
  })),
);
const LoadedEvaluationsSection = lazy(() =>
  import("@/settings/EvaluationsSection.js").then((module) => ({
    default: module.EvaluationsSection,
  })),
);
const LoadedVoiceSection = lazy(() =>
  import("@/settings/VoiceSection.js").then((module) => ({
    default: module.VoiceSection,
  })),
);
const LoadedRemoteControlSection = lazy(() =>
  import("@/settings/RemoteControlSection.js").then((module) => ({
    default: module.RemoteControlSection,
  })),
);
const LoadedMessagingChannelsSection = lazy(() =>
  import("@/settings/MessagingChannelsSection.js").then((module) => ({
    default: module.MessagingChannelsSection,
  })),
);
const LoadedSidecarsSection = lazy(() =>
  import("@/settings/SidecarsSection.js").then((module) => ({
    default: module.SidecarsSection,
  })),
);
const LoadedConnectorsSection = lazy(() =>
  import("@/settings/ConnectorsSection.js").then((module) => ({
    default: module.ConnectorsSection,
  })),
);
const LoadedMemorySettingsSection = lazy(() =>
  import("@/settings/MemorySettingsSection.js").then((module) => ({
    default: module.MemorySettingsSection,
  })),
);
const LoadedAuditLogSection = lazy(() =>
  import("@/settings/AuditLogSection.js").then((module) => ({
    default: module.AuditLogSection,
  })),
);
const LoadedWorkspaceFileSearchSection = lazy(() =>
  import("@/settings/WorkspaceFileSearchSection.js").then((module) => ({
    default: module.WorkspaceFileSearchSection,
  })),
);

export function ModelComparisonsSection(props: ComponentProps<typeof ModelComparisonsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedModelComparisonsSection {...props} />
    </Suspense>
  );
}

export function DecisionPlaygroundSection(props: ComponentProps<typeof DecisionPlaygroundSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedDecisionPlaygroundSection {...props} />
    </Suspense>
  );
}

export function KnowledgeSection(props: ComponentProps<typeof KnowledgeSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedKnowledgeSection {...props} />
    </Suspense>
  );
}

export function CodeMapSection(props: ComponentProps<typeof CodeMapSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedCodeMapSection {...props} />
    </Suspense>
  );
}

export function BrowserSettingsSection(props: ComponentProps<typeof BrowserSettingsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedBrowserSettingsSection {...props} />
    </Suspense>
  );
}

export function ComputerUseSection(props: ComponentProps<typeof ComputerUseSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedComputerUseSection {...props} />
    </Suspense>
  );
}

export function EvaluationsSection(props: ComponentProps<typeof EvaluationsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedEvaluationsSection {...props} />
    </Suspense>
  );
}

export function VoiceSection() {
  return (
    <Suspense fallback={null}>
      <LoadedVoiceSection />
    </Suspense>
  );
}

export function RemoteControlSection() {
  return (
    <Suspense fallback={null}>
      <LoadedRemoteControlSection />
    </Suspense>
  );
}

export function MessagingChannelsSection() {
  return (
    <Suspense fallback={null}>
      <LoadedMessagingChannelsSection />
    </Suspense>
  );
}

export function SidecarsSection() {
  return (
    <Suspense fallback={null}>
      <LoadedSidecarsSection />
    </Suspense>
  );
}

export function ConnectorsSection(props: ComponentProps<typeof ConnectorsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedConnectorsSection {...props} />
    </Suspense>
  );
}

export function MemorySettingsSection(props: ComponentProps<typeof MemorySettingsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedMemorySettingsSection {...props} />
    </Suspense>
  );
}

export function AuditLogSection(props: ComponentProps<typeof AuditLogSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedAuditLogSection {...props} />
    </Suspense>
  );
}

export function WorkspaceFileSearchSection(props: ComponentProps<typeof WorkspaceFileSearchSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedWorkspaceFileSearchSection {...props} />
    </Suspense>
  );
}

// Batch 2 (row 3495):
import type { SubagentsSection as SubagentsSectionImpl } from "@/settings/SubagentsSection.js";
import type { PluginsSection as PluginsSectionImpl } from "@/settings/PluginsSection.js";
import type { ModelLibrarySection as ModelLibrarySectionImpl } from "@/settings/model-library/ModelLibrarySection.js";
import type { HooksSection as HooksSectionImpl } from "@/settings/HooksSection.js";
import type { LocalModelsSection as LocalModelsSectionImpl } from "@/settings/LocalModelsSection.js";
import type { CodingAgentsSection as CodingAgentsSectionImpl } from "@/settings/CodingAgentsSection.js";
import type { InstructionsRulesSection as InstructionsRulesSectionImpl } from "@/settings/InstructionsRulesSection.js";
import type { GitSettingsSection as GitSettingsSectionImpl } from "@/settings/GitSettingsSection.js";
import type { EnvironmentsSection as EnvironmentsSectionImpl } from "@/environments/EnvironmentsSection.js";
import type { ModelProviderSection as ModelProviderSectionImpl } from "@/settings/ModelProviderSection.js";
import type { PrivacyNetworkSection as PrivacyNetworkSectionImpl } from "@/settings/PrivacyNetworkSection.js";
import type { ShortcutSettingsSection as ShortcutSettingsSectionImpl } from "@/settings/ShortcutSettingsSection.js";

const LoadedSubagentsSection = lazy(() =>
  import("@/settings/SubagentsSection.js").then((module) => ({ default: module.SubagentsSection })),
);

const LoadedPluginsSection = lazy(() =>
  import("@/settings/PluginsSection.js").then((module) => ({ default: module.PluginsSection })),
);

const LoadedModelLibrarySection = lazy(() =>
  import("@/settings/model-library/ModelLibrarySection.js").then((module) => ({ default: module.ModelLibrarySection })),
);

const LoadedHooksSection = lazy(() =>
  import("@/settings/HooksSection.js").then((module) => ({ default: module.HooksSection })),
);

const LoadedLocalModelsSection = lazy(() =>
  import("@/settings/LocalModelsSection.js").then((module) => ({ default: module.LocalModelsSection })),
);

const LoadedAutoTuneLabSection = lazy(() =>
  import("@/settings/local-models/AutoTuneLabSection.js").then((module) => ({ default: module.AutoTuneLabSection })),
);

const LoadedCodingAgentsSection = lazy(() =>
  import("@/settings/CodingAgentsSection.js").then((module) => ({ default: module.CodingAgentsSection })),
);

const LoadedInstructionsRulesSection = lazy(() =>
  import("@/settings/InstructionsRulesSection.js").then((module) => ({ default: module.InstructionsRulesSection })),
);

const LoadedGitSettingsSection = lazy(() =>
  import("@/settings/GitSettingsSection.js").then((module) => ({ default: module.GitSettingsSection })),
);

const LoadedEnvironmentsSection = lazy(() =>
  import("@/environments/EnvironmentsSection.js").then((module) => ({ default: module.EnvironmentsSection })),
);

const LoadedModelProviderSection = lazy(() =>
  import("@/settings/ModelProviderSection.js").then((module) => ({ default: module.ModelProviderSection })),
);

const LoadedPrivacyNetworkSection = lazy(() =>
  import("@/settings/PrivacyNetworkSection.js").then((module) => ({ default: module.PrivacyNetworkSection })),
);

const LoadedSecretsSection = lazy(() =>
  import("@/settings/SecretsSection.js").then((module) => ({ default: module.SecretsSection })),
);

const LoadedWebSearchSection = lazy(() =>
  import("@/settings/WebSearchSection.js").then((module) => ({ default: module.WebSearchSection })),
);

const LoadedShortcutSettingsSection = lazy(() =>
  import("@/settings/ShortcutSettingsSection.js").then((module) => ({ default: module.ShortcutSettingsSection })),
);

export function SubagentsSection(props: ComponentProps<typeof SubagentsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedSubagentsSection {...props} />
    </Suspense>
  );
}

export function PluginsSection(props: ComponentProps<typeof PluginsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedPluginsSection {...props} />
    </Suspense>
  );
}

export function ModelLibrarySection(props: ComponentProps<typeof ModelLibrarySectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedModelLibrarySection {...props} />
    </Suspense>
  );
}

export function HooksSection(props: ComponentProps<typeof HooksSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedHooksSection {...props} />
    </Suspense>
  );
}

export function LocalModelsSection(props: ComponentProps<typeof LocalModelsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedLocalModelsSection {...props} />
    </Suspense>
  );
}

export function AutoTuneLabSection() {
  return (
    <Suspense fallback={null}>
      <LoadedAutoTuneLabSection />
    </Suspense>
  );
}

export function CodingAgentsSection(props: ComponentProps<typeof CodingAgentsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedCodingAgentsSection {...props} />
    </Suspense>
  );
}

export function InstructionsRulesSection(props: ComponentProps<typeof InstructionsRulesSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedInstructionsRulesSection {...props} />
    </Suspense>
  );
}

export function GitSettingsSection(props: ComponentProps<typeof GitSettingsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedGitSettingsSection {...props} />
    </Suspense>
  );
}

export function EnvironmentsSection(props: ComponentProps<typeof EnvironmentsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedEnvironmentsSection {...props} />
    </Suspense>
  );
}

export function ModelProviderSection(props: ComponentProps<typeof ModelProviderSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedModelProviderSection {...props} />
    </Suspense>
  );
}

export function PrivacyNetworkSection(props: ComponentProps<typeof PrivacyNetworkSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedPrivacyNetworkSection {...props} />
    </Suspense>
  );
}

export function SecretsSection() {
  return (
    <Suspense fallback={null}>
      <LoadedSecretsSection />
    </Suspense>
  );
}

export function WebSearchSection() {
  return (
    <Suspense fallback={null}>
      <LoadedWebSearchSection />
    </Suspense>
  );
}

export function ShortcutSettingsSection(props: ComponentProps<typeof ShortcutSettingsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedShortcutSettingsSection {...props} />
    </Suspense>
  );
}

// Batch 3 (row 3495):
import type { DataStorageSection as DataStorageSectionImpl } from "@/settings/DataStorageSection.js";
import type { DiagnosticsSection as DiagnosticsSectionImpl } from "@/settings/DiagnosticsSection.js";
import type { ExtensionsSection as ExtensionsSectionImpl } from "@/settings/ExtensionsSection.js";
import type { McpAppsSection as McpAppsSectionImpl } from "@/settings/McpAppsSection.js";
import type { WeightSpaceSection as WeightSpaceSectionImpl } from "@/settings/weight-space/WeightSpaceSection.js";
import type { DotSection as DotSectionImpl } from "@/settings/dot/DotSection.js";
import type { InsightsSection as InsightsSectionImpl } from "@/settings/InsightsSection.js";
import type { SetupShareSection as SetupShareSectionImpl } from "@/settings/SetupShareSection.js";
import type { MediaSection as MediaSectionImpl } from "@/settings/media/MediaSection.js";
import type { AppCliSection as AppCliSectionImpl } from "@/settings/AppCliSection.js";
import type { LearnedShortcutsSection as LearnedShortcutsSectionImpl } from "@/settings/LearnedShortcutsSection.js";
import type { CommandSandboxSection as CommandSandboxSectionImpl } from "@/settings/CommandSandboxSection.js";

const LoadedDataStorageSection = lazy(() =>
  import("@/settings/DataStorageSection.js").then((module) => ({ default: module.DataStorageSection })),
);

const LoadedDiagnosticsSection = lazy(() =>
  import("@/settings/DiagnosticsSection.js").then((module) => ({ default: module.DiagnosticsSection })),
);

const LoadedExtensionsSection = lazy(() =>
  import("@/settings/ExtensionsSection.js").then((module) => ({ default: module.ExtensionsSection })),
);

const LoadedMcpAppsSection = lazy(() =>
  import("@/settings/McpAppsSection.js").then((module) => ({ default: module.McpAppsSection })),
);

const LoadedEngineApiSection = lazy(() =>
  import("@/settings/engine-api/EngineApiSection.js").then((module) => ({ default: module.EngineApiSection })),
);

const LoadedWeightSpaceSection = lazy(() =>
  import("@/settings/weight-space/WeightSpaceSection.js").then((module) => ({ default: module.WeightSpaceSection })),
);

const LoadedDotSection = lazy(() =>
  import("@/settings/dot/DotSection.js").then((module) => ({ default: module.DotSection })),
);

const LoadedInsightsSection = lazy(() =>
  import("@/settings/InsightsSection.js").then((module) => ({ default: module.InsightsSection })),
);

const LoadedSetupShareSection = lazy(() =>
  import("@/settings/SetupShareSection.js").then((module) => ({ default: module.SetupShareSection })),
);

const LoadedAdvancedSection = lazy(() =>
  import("@/settings/AdvancedSection.js").then((module) => ({ default: module.AdvancedSection })),
);

const LoadedExperimentalSection = lazy(() =>
  import("@/settings/ExperimentalSection.js").then((module) => ({ default: module.ExperimentalSection })),
);

const LoadedMediaSection = lazy(() =>
  import("@/settings/media/MediaSection.js").then((module) => ({ default: module.MediaSection })),
);

const LoadedAppCliSection = lazy(() =>
  import("@/settings/AppCliSection.js").then((module) => ({ default: module.AppCliSection })),
);

const LoadedLearnedShortcutsSection = lazy(() =>
  import("@/settings/LearnedShortcutsSection.js").then((module) => ({ default: module.LearnedShortcutsSection })),
);

const LoadedCommandSandboxSection = lazy(() =>
  import("@/settings/CommandSandboxSection.js").then((module) => ({ default: module.CommandSandboxSection })),
);

export function DataStorageSection(props: ComponentProps<typeof DataStorageSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedDataStorageSection {...props} />
    </Suspense>
  );
}

export function DiagnosticsSection(props: ComponentProps<typeof DiagnosticsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedDiagnosticsSection {...props} />
    </Suspense>
  );
}

export function ExtensionsSection(props: ComponentProps<typeof ExtensionsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedExtensionsSection {...props} />
    </Suspense>
  );
}

export function McpAppsSection(props: ComponentProps<typeof McpAppsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedMcpAppsSection {...props} />
    </Suspense>
  );
}

export function EngineApiSection() {
  return (
    <Suspense fallback={null}>
      <LoadedEngineApiSection />
    </Suspense>
  );
}

export function WeightSpaceSection(props: ComponentProps<typeof WeightSpaceSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedWeightSpaceSection {...props} />
    </Suspense>
  );
}

export function DotSection(props: ComponentProps<typeof DotSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedDotSection {...props} />
    </Suspense>
  );
}

export function InsightsSection(props: ComponentProps<typeof InsightsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedInsightsSection {...props} />
    </Suspense>
  );
}

export function SetupShareSection(props: ComponentProps<typeof SetupShareSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedSetupShareSection {...props} />
    </Suspense>
  );
}

export function AdvancedSection() {
  return (
    <Suspense fallback={null}>
      <LoadedAdvancedSection />
    </Suspense>
  );
}

export function ExperimentalSection() {
  return (
    <Suspense fallback={null}>
      <LoadedExperimentalSection />
    </Suspense>
  );
}

export function MediaSection(props: ComponentProps<typeof MediaSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedMediaSection {...props} />
    </Suspense>
  );
}

export function AppCliSection(props: ComponentProps<typeof AppCliSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedAppCliSection {...props} />
    </Suspense>
  );
}

export function LearnedShortcutsSection(props: ComponentProps<typeof LearnedShortcutsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedLearnedShortcutsSection {...props} />
    </Suspense>
  );
}

export function CommandSandboxSection(props: ComponentProps<typeof CommandSandboxSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedCommandSandboxSection {...props} />
    </Suspense>
  );
}

// Batch 4 (row 3495):
import type { AgentBehaviorSection as AgentBehaviorSectionImpl } from "@/settings/agent-behavior/AgentBehaviorSection.js";
import type { WorkspaceDependenciesSection as WorkspaceDependenciesSectionImpl } from "@/settings/WorkspaceDependenciesSection.js";
import type { ProjectFoldersSection as ProjectFoldersSectionImpl } from "@/settings/ProjectFoldersSection.js";
import type { AgentsOverviewSection as AgentsOverviewSectionImpl } from "@/settings/AgentsOverviewSection.js";
import type { SkillCuratorCard as SkillCuratorCardImpl } from "@/settings/SkillCuratorCard.js";
import type { MigrationSection as MigrationSectionImpl } from "@/settings/MigrationSection.js";
import type { FolderTrustSettingsCard as FolderTrustSettingsCardImpl } from "@/settings/FolderTrustSettingsCard.js";
import type { SecurityHookCard as SecurityHookCardImpl } from "@/settings/SecurityHookCard.js";
import type { AutoFormatSettingsCard as AutoFormatSettingsCardImpl } from "@/settings/AutoFormatSettingsCard.js";
import type { GitCheckpointSettingsCard as GitCheckpointSettingsCardImpl } from "@/settings/GitCheckpointSettingsCard.js";

const LoadedAgentBehaviorSection = lazy(() =>
  import("@/settings/agent-behavior/AgentBehaviorSection.js").then((module) => ({ default: module.AgentBehaviorSection })),
);

const LoadedPersonalizationSection = lazy(() =>
  import("@/settings/PersonalizationSection.js").then((module) => ({ default: module.PersonalizationSection })),
);

const LoadedWorkspaceDependenciesSection = lazy(() =>
  import("@/settings/WorkspaceDependenciesSection.js").then((module) => ({ default: module.WorkspaceDependenciesSection })),
);

const LoadedProjectFoldersSection = lazy(() =>
  import("@/settings/ProjectFoldersSection.js").then((module) => ({ default: module.ProjectFoldersSection })),
);

const LoadedFilesFolderSection = lazy(() =>
  import("@/settings/FilesFolderSection.js").then((module) => ({ default: module.FilesFolderSection })),
);

const LoadedWhatsNewSection = lazy(() =>
  import("@/settings/WhatsNewSection.js").then((module) => ({ default: module.WhatsNewSection })),
);

const LoadedCommandLineSection = lazy(() =>
  import("@/settings/CommandLineSection.js").then((module) => ({ default: module.CommandLineSection })),
);

const LoadedAgentsOverviewSection = lazy(() =>
  import("@/settings/AgentsOverviewSection.js").then((module) => ({ default: module.AgentsOverviewSection })),
);

const LoadedSkillCuratorCard = lazy(() =>
  import("@/settings/SkillCuratorCard.js").then((module) => ({ default: module.SkillCuratorCard })),
);

const LoadedMigrationSection = lazy(() =>
  import("@/settings/MigrationSection.js").then((module) => ({ default: module.MigrationSection })),
);

const LoadedSourceControlAccountsSection = lazy(() =>
  import("@/settings/SourceControlAccountsSection.js").then((module) => ({ default: module.SourceControlAccountsSection })),
);

const LoadedFolderTrustSettingsCard = lazy(() =>
  import("@/settings/FolderTrustSettingsCard.js").then((module) => ({ default: module.FolderTrustSettingsCard })),
);

const LoadedSecurityHookCard = lazy(() =>
  import("@/settings/SecurityHookCard.js").then((module) => ({ default: module.SecurityHookCard })),
);

const LoadedAutoFormatSettingsCard = lazy(() =>
  import("@/settings/AutoFormatSettingsCard.js").then((module) => ({ default: module.AutoFormatSettingsCard })),
);

const LoadedGitCheckpointSettingsCard = lazy(() =>
  import("@/settings/GitCheckpointSettingsCard.js").then((module) => ({ default: module.GitCheckpointSettingsCard })),
);

export function AgentBehaviorSection(props: ComponentProps<typeof AgentBehaviorSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedAgentBehaviorSection {...props} />
    </Suspense>
  );
}

export function PersonalizationSection() {
  return (
    <Suspense fallback={null}>
      <LoadedPersonalizationSection />
    </Suspense>
  );
}

export function WorkspaceDependenciesSection(props: ComponentProps<typeof WorkspaceDependenciesSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedWorkspaceDependenciesSection {...props} />
    </Suspense>
  );
}

export function ProjectFoldersSection(props: ComponentProps<typeof ProjectFoldersSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedProjectFoldersSection {...props} />
    </Suspense>
  );
}

export function FilesFolderSection() {
  return (
    <Suspense fallback={null}>
      <LoadedFilesFolderSection />
    </Suspense>
  );
}

export function WhatsNewSection() {
  return (
    <Suspense fallback={null}>
      <LoadedWhatsNewSection />
    </Suspense>
  );
}

export function CommandLineSection() {
  return (
    <Suspense fallback={null}>
      <LoadedCommandLineSection />
    </Suspense>
  );
}

export function AgentsOverviewSection(props: ComponentProps<typeof AgentsOverviewSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedAgentsOverviewSection {...props} />
    </Suspense>
  );
}

export function SkillCuratorCard(props: ComponentProps<typeof SkillCuratorCardImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedSkillCuratorCard {...props} />
    </Suspense>
  );
}

export function MigrationSection(props: ComponentProps<typeof MigrationSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedMigrationSection {...props} />
    </Suspense>
  );
}

export function SourceControlAccountsSection() {
  return (
    <Suspense fallback={null}>
      <LoadedSourceControlAccountsSection />
    </Suspense>
  );
}

export function FolderTrustSettingsCard(props: ComponentProps<typeof FolderTrustSettingsCardImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedFolderTrustSettingsCard {...props} />
    </Suspense>
  );
}

export function SecurityHookCard(props: ComponentProps<typeof SecurityHookCardImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedSecurityHookCard {...props} />
    </Suspense>
  );
}

export function AutoFormatSettingsCard(props: ComponentProps<typeof AutoFormatSettingsCardImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedAutoFormatSettingsCard {...props} />
    </Suspense>
  );
}

export function GitCheckpointSettingsCard(props: ComponentProps<typeof GitCheckpointSettingsCardImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedGitCheckpointSettingsCard {...props} />
    </Suspense>
  );
}

// Batch 5 (final section-like imports, row 3495):
import type { WorkspaceLookasideSettingsGroup as WorkspaceLookasideSettingsGroupImpl } from "@/settings/WorkspaceLookasideSettingsGroup.js";
import type { UsageStatsSection as UsageStatsSectionImpl } from "@/settings/UsageStatsSection.js";

const LoadedWorkspaceLookasideSettingsGroup = lazy(() =>
  import("@/settings/WorkspaceLookasideSettingsGroup.js").then((module) => ({ default: module.WorkspaceLookasideSettingsGroup })),
);

const LoadedUsageStatsSection = lazy(() =>
  import("@/settings/UsageStatsSection.js").then((module) => ({ default: module.UsageStatsSection })),
);

const LoadedBackgroundTerminalsGroup = lazy(() =>
  import("@/settings/BackgroundTerminalsGroup.js").then((module) => ({ default: module.BackgroundTerminalsGroup })),
);

const LoadedTerminalRuntimeSettingsGroup = lazy(() =>
  import("@/settings/TerminalRuntimeSettingsGroup.js").then((module) => ({ default: module.TerminalRuntimeSettingsGroup })),
);

const LoadedTerminalReplaySettingsGroup = lazy(() =>
  import("@/settings/TerminalReplaySettingsGroup.js").then((module) => ({ default: module.TerminalReplaySettingsGroup })),
);

const LoadedTerminalWorkbenchSettingsGroup = lazy(() =>
  import("@/settings/TerminalWorkbenchSettingsGroup.js").then((module) => ({ default: module.TerminalWorkbenchSettingsGroup })),
);

const LoadedTerminalShellProfilesSettings = lazy(() =>
  import("@/settings/TerminalShellProfilesSettings.js").then((module) => ({ default: module.TerminalShellProfilesSettings })),
);

export function WorkspaceLookasideSettingsGroup(props: ComponentProps<typeof WorkspaceLookasideSettingsGroupImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedWorkspaceLookasideSettingsGroup {...props} />
    </Suspense>
  );
}

export function UsageStatsSection(props: ComponentProps<typeof UsageStatsSectionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedUsageStatsSection {...props} />
    </Suspense>
  );
}

export function BackgroundTerminalsGroup() {
  return (
    <Suspense fallback={null}>
      <LoadedBackgroundTerminalsGroup />
    </Suspense>
  );
}

export function TerminalRuntimeSettingsGroup() {
  return (
    <Suspense fallback={null}>
      <LoadedTerminalRuntimeSettingsGroup />
    </Suspense>
  );
}

export function TerminalReplaySettingsGroup() {
  return (
    <Suspense fallback={null}>
      <LoadedTerminalReplaySettingsGroup />
    </Suspense>
  );
}

export function TerminalWorkbenchSettingsGroup() {
  return (
    <Suspense fallback={null}>
      <LoadedTerminalWorkbenchSettingsGroup />
    </Suspense>
  );
}

export function TerminalShellProfilesSettings() {
  return (
    <Suspense fallback={null}>
      <LoadedTerminalShellProfilesSettings />
    </Suspense>
  );
}
