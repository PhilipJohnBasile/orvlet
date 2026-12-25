/* eslint-disable max-lines -- Skills management panels need to share screening, installation and interacting status, focus maintenance easier to consistency */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SkillImportDialog } from "@/settings/SkillImportDialog.js";
import { SkillSuggestionSettings } from "@/settings/SkillSuggestionSettings.js";
import { SkillMcpDependencies } from "@/settings/SkillMcpDependencies.js";
import { setPendingSettingsPluginIntent } from "@/lib/settingsNavigation.js";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Trash2,
  UploadCloud,
  WandSparkles,
} from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { SectionRows } from "@/components/ui/page-shell.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Switch } from "@/components/ui/switch.js";
import type {
  OrvletSkillReferenceCatalogEntry,
  OrvletProvider,
  SkillDiagnostic,
  SkillDiagnosticCode,
  SkillSummary,
  SkillsCapability,
  RemoteTarget,
} from "@orvlet/shared";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletSessionService } from "@/hooks/useOrvletSessionService.js";
import {
  useBaseWorkspaceServices,
  useWorkspaceServicesResolution,
} from "@/hooks/useWorkspaceServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getEnabledSkillMentionItems } from "@/mentions/providers/skillsMentionProvider.js";
import { filterSkillsForProvider } from "@/lib/skillSourceFilter.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/orvletDraftSkillInvalidation.js";
import { PluginStoreAvatar } from "@/settings/PluginStoreAvatar.js";
import { SettingsResourceHeaderActions } from "@/settings/SettingsResourceHeaderActions.js";
import { SettingsResourceGroupHeader } from "@/settings/SettingsResourceGroup.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import {
  PluginInstallEmptyState,
  PluginLoadingState,
  PluginSearchEmptyState,
} from "@/settings/PluginInstallEmptyState.js";
import {
  resolvePluginDisplayName,
  resolveUniquePluginListingByName,
} from "@/settings/pluginStoreListing.js";
import { groupSkillsByPlugin } from "@/settings/pluginManagedResourceGroups.js";
import { SkillsImportDialog } from "@/settings/ExternalAgentImportDialog.js";
import { formatRemoteSkillSyncTarget } from "@/settings/RemoteSkillSyncDialog.js";
import { RemoteSyncDialogs, shouldShowRemoteSyncActions } from "@/settings/RemoteSyncActions.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import {
  groupScopedSkillsBySource,
  selectPluginsForScope,
  selectSkillsForScope,
} from "@/settings/pluginCapabilityProjection.js";

export function projectSkillCopyDestination(
  skill: Pick<SkillSummary, "scope" | "path" | "sourcePath">,
  workspacePath: string | null,
): string | null {
  if (skill.scope !== "workspace" || !workspacePath) return null;
  const separator = workspacePath.includes("\\") ? "\\" : "/";
  const root = workspacePath.replace(/[\\/]+$/u, "");
  const common = [root, ".orvlet", "skills"].join(separator) + separator;
  if ((skill.sourcePath ?? skill.path).startsWith(common)) return null;
  const directory = skill.path.split(/[\\/]/u).at(-2);
  return directory ? [common + directory, "SKILL.md"].join(separator) : null;
}

function getWorkspaceBasename(workspacePath: string | null): string {
  if (!workspacePath) return "";
  return workspacePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? workspacePath;
}

function formatSkillPublishedAt(timestamp: number | undefined): string | null {
  if (timestamp === undefined) {
    return null;
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function SkillDetailField({
  label,
  value,
  mono = false,
  className = "",
}: {
  label: string;
  value: string | null | undefined;
  mono?: boolean;
  className?: string;
}) {
  if (!value) {
    return null;
  }
  return (
    <div className={`min-w-0 ${className}`}>
      <div className="text-ui-base font-medium text-foreground">{label}</div>
      <div
        className={[
          "mt-1 break-words text-ui-base text-foreground-subtle",
          mono ? "break-all font-mono" : "",
        ].join(" ")}
      >
        {value}
      </div>
    </div>
  );
}

function SkillPathDetailField({
  label,
  path,
  openLabel,
  onOpen,
}: {
  label: string;
  path: string;
  openLabel: string;
  onOpen: () => void;
}) {
  return (
    <div className="min-w-0 col-span-2">
      <div className="text-ui-base font-medium text-foreground">{label}</div>
      <div className="mt-1">
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-label={openLabel}
          title={openLabel}
          className="inline-flex h-auto max-w-full items-baseline gap-1.5 whitespace-normal break-all px-0 py-0 text-left align-baseline font-mono text-ui-base font-normal text-foreground-subtle underline-offset-2 hover:text-foreground hover:underline"
          onClick={onOpen}
        >
          <span>{path}</span>
          <ExternalLink className="relative top-px size-3 shrink-0" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

interface SkillsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  scopeFilter: "user" | "workspace";
  searchQuery: string;
  onVisibleCountChange?: (count: number) => void;
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onDetailOpenChange?: (open: boolean) => void;
  onOpenPluginStore?: () => void;
  showMarketplaceBreadcrumb?: boolean;
  reportDetailBreadcrumb?: boolean;
}

export function SkillsSection({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  remoteTarget,
  scopeFilter,
  searchQuery,
  onVisibleCountChange,
  onCreateTask,
  onDetailOpenChange,
  onOpenPluginStore,
  showMarketplaceBreadcrumb = false,
  reportDetailBreadcrumb = false,
}: SkillsSectionProps) {
  const { intl, locale } = useOrvletIntl();
  const platform = usePlatform();
  const [skillImportOpen, setSkillImportOpen] = useState(false);
  const baseServices = useBaseWorkspaceServices();
  const plugins = usePluginManagementStore((state) => state.plugins);
  const installedPlugins = usePluginManagementStore((state) => state.installedPlugins);
  const availablePlugins = usePluginManagementStore((state) => state.availablePlugins);
  const pluginListingById = useMemo(
    () => new Map(availablePlugins.map((plugin) => [plugin.id, plugin.listing])),
    [availablePlugins],
  );
  const pluginWorkspacePath = usePluginManagementStore((state) => state.workspacePath);
  const pluginWorkspaceIdentity = usePluginManagementStore((state) => state.workspaceIdentity);
  const pluginConfigScope = usePluginManagementStore((state) => state.configScope);
  const initializePlugins = usePluginManagementStore((state) => state.initialize);
  // useConfirmDialog is a pure Zustand selector hook, preserving hook order stability.
  const confirmDialog = useConfirmDialog();
  const activeWorkspacePath = workspacePath ?? null;
  const activeWorkspaceIdentity = workspaceIdentity;
  const targetServiceResolution = useWorkspaceServicesResolution(
    activeWorkspacePath,
    remoteSessionId,
    activeWorkspaceIdentity,
    remoteTarget,
  );
  // PluginsSection has been given Scope target to enter, but Skills from the present ServiceProvider
  // Service, which leads to distance host Less routing. read and remote synchronization skills are the same target Analysis of the results.
  const { pluginManagementService, skillSyncService, skillsService, mcpSyncService } =
    targetServiceResolution.services;
  const orvletSessionService = useOrvletSessionService(
    activeWorkspacePath ?? undefined,
    undefined,
    activeWorkspaceIdentity,
  );
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [capability, setCapability] = useState<SkillsCapability | null>(null);
  const [loadedSkillTargetKey, setLoadedSkillTargetKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = searchQuery;
  const [selectedSkill, setSelectedSkill] = useState<SkillSummary | null>(null);
  useEffect(() => {
    onDetailOpenChange?.(selectedSkill !== null);
  }, [onDetailOpenChange, selectedSkill]);
  const [diagnostics, setDiagnostics] = useState<SkillDiagnostic[]>([]);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [remoteSkillSyncOpen, setRemoteSkillSyncOpen] = useState(false);
  const latestRequestIdRef = useRef(0);
  const pluginInventory = useRef<{ targetKey: string; ready: Promise<void> } | null>(null);
  const activeSkillTargetKey = activeWorkspaceIdentity?.trim() || activeWorkspacePath || "";
  const projectionMatchesTarget =
    !activeWorkspacePath || loadedSkillTargetKey === activeSkillTargetKey;
  const pendingCreation = useRef<symbol | null>(null);
  const [creatingSkill, setCreatingSkill] = useState(false);
  useLayoutEffect(() => {
    setCreatingSkill(false);
    return () => { pendingCreation.current = null; };
  }, [activeWorkspaceIdentity, activeWorkspacePath, scopeFilter, targetServiceResolution]);

  const workspaceLabel = getWorkspaceBasename(activeWorkspacePath);
  const connectedRemoteSyncTarget =
    targetServiceResolution.rpcReady &&
    shouldShowRemoteSyncActions({
      remoteSessionId,
      remoteTarget,
      clientMode: "desktop-continuous" as const,
      hasLocalSourceService: Boolean(baseServices.skillSyncService),
    }) &&
    activeWorkspacePath
      ? remoteTarget
      : null;
  const remoteSkillSyncTargetLabel = connectedRemoteSyncTarget
    ? formatRemoteSkillSyncTarget(connectedRemoteSyncTarget, activeWorkspacePath ?? "")
    : "";

  const renderScopeLabel = useCallback(
    (skill: SkillSummary): string => {
      switch (skill.scope) {
        case "workspace":
          // workspace The area of action shows workspace Name and No workspace Return to the General Document.
          return (
            workspaceLabel ||
            intl.formatMessage({
              id: "settings.skills.scope.workspaceFallback",
            })
          );
        case "plugin":
          return skill.pluginName?.trim()
            ? resolvePluginDisplayName(
                {
                  name: skill.pluginName,
                  listing:
                    (skill.pluginId ? pluginListingById.get(skill.pluginId) : undefined) ??
                    resolveUniquePluginListingByName(availablePlugins, skill.pluginName),
                },
                locale,
              )
            : intl.formatMessage({ id: "settings.skills.scope.plugin" });
        case "user":
        default:
          return intl.formatMessage({ id: "settings.skills.scope.personal" });
      }
    },
    [availablePlugins, intl, locale, pluginListingById, workspaceLabel],
  );

  const renderDiagnosticCodeLabel = useCallback(
    (code: SkillDiagnosticCode): string =>
      intl.formatMessage({ id: `settings.skills.diagnostics.code.${code}` }),
    [intl],
  );

  const loadSkills = useCallback(
    async (showBlockingLoading: boolean) => {
      if (!targetServiceResolution.rpcReady) return;
      if (!activeWorkspacePath) {
        setSkills([]);
        setCapability(null);
        setDiagnostics([]);
        setError(null);
        setLoading(false);
        setLoadedSkillTargetKey("");
        return;
      }
      const requestTargetKey = activeWorkspaceIdentity?.trim() || activeWorkspacePath;
      const inventory = pluginInventory.current;
      if (!inventory || inventory.targetKey !== requestTargetKey) return;
      const requestId = ++latestRequestIdRef.current;
      setLoading(showBlockingLoading);
      setError(null);
      try {
        await inventory.ready;
        if (requestId !== latestRequestIdRef.current) return;
        const result = await skillsService.list({
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          provider: ORVLET_AGENT_PROVIDER,
        });
        if (requestId !== latestRequestIdRef.current) {
          return;
        }
        setSkills(result.skills);
        setCapability(result.capability);
        setDiagnostics(result.diagnostics);
        setLoadedSkillTargetKey(requestTargetKey);
        setLoading(false);
      } catch (loadError) {
        if (requestId !== latestRequestIdRef.current) {
          return;
        }
        setSkills([]);
        setCapability(null);
        setDiagnostics([]);
        setLoadedSkillTargetKey(requestTargetKey);
        setLoading(false);
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    },
    [activeWorkspaceIdentity, activeWorkspacePath, skillsService, targetServiceResolution.rpcReady],
  );

  useEffect(() => {
    if (!targetServiceResolution.rpcReady) {
      latestRequestIdRef.current += 1;
      setLoading(false);
      setError(null);
      setImportDialogOpen(false);
      setRemoteSkillSyncOpen(false);
      return;
    }
    if (activeWorkspacePath) {
      pluginInventory.current = {
        targetKey: activeSkillTargetKey,
        // The inventory seeds bundled skills. Direct skills can still load if the catalog fails.
        ready: initializePlugins({
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          configScope: scopeFilter,
          pluginService: pluginManagementService,
        }).catch(() => undefined),
      };
    }
    void loadSkills(true);
    return () => {
      latestRequestIdRef.current += 1;
      pluginInventory.current = null;
    };
  }, [
    activeSkillTargetKey, activeWorkspaceIdentity, activeWorkspacePath, initializePlugins,
    loadSkills, pluginManagementService, scopeFilter, targetServiceResolution.rpcReady,
  ]);

  const refresh = useCallback(async () => {
    await loadSkills(false);
  }, [loadSkills]);

  const refreshSharedSkillStoreForCurrentWorkspace = useCallback(async () => {
    await refreshSharedSkillStoreForWorkspace({
      workspacePath: activeWorkspacePath,
      workspaceIdentity: activeWorkspaceIdentity,
      skillsService,
    });
  }, [activeWorkspaceIdentity, activeWorkspacePath, skillsService]);

  const setEnabled = useCallback(
    async (skillId: string, enabled: boolean) => {
      if (!activeWorkspacePath) {
        return;
      }
      // After removing the three-party source, the skill state is unified Orvlet Agent Avoid the old, avoid the old provider The front line brings the bars to move.
      const targetSkill = skills.find((skill) => skill.id === skillId);
      const effectiveProvider: OrvletProvider = ORVLET_AGENT_PROVIDER;
      try {
        await skillsService.setEnabled({
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          provider: effectiveProvider,
          scope: targetSkill?.scope,
          skillId,
          enabled,
        });
        await invalidateDeferredDraftSessionForSkillChange({
          orvletSessionService,
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          reason: "settings-skill-enabled",
        });
        await Promise.all([loadSkills(false), refreshSharedSkillStoreForCurrentWorkspace()]);
      } catch (setEnabledError) {
        setError(
          setEnabledError instanceof Error ? setEnabledError.message : String(setEnabledError),
        );
      }
    },
    [
      activeWorkspaceIdentity,
      activeWorkspacePath,
      loadSkills,
      refreshSharedSkillStoreForCurrentWorkspace,
      skills,
      skillsService,
      orvletSessionService,
    ],
  );

  // Remove Local Skills: plugin Action field skills cannot be deleted separately (managed by uninstalled plugins), the caller has been in UI Close its entrance.
  // Repeat Application Root Confirmation Window has been charged store (useConfirmDialog), The process of deletion remains consistent with the sub-intelligence process.
  const handleDeleteSkill = useCallback(
    async (skill: SkillSummary) => {
      if (!activeWorkspacePath || skill.scope === "plugin") {
        return;
      }
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "settings.skills.delete.title" }),
        description: intl.formatMessage(
          { id: "settings.skills.delete.description" },
          { name: skill.name },
        ),
        confirmLabel: intl.formatMessage({ id: "common.delete" }),
      });
      if (!confirmed) {
        return;
      }
      try {
        await skillsService.deleteSkill({
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          skillId: skill.id,
        });
        await invalidateDeferredDraftSessionForSkillChange({
          orvletSessionService,
          workspacePath: activeWorkspacePath,
          workspaceIdentity: activeWorkspaceIdentity,
          reason: "settings-skill-delete",
        });
        if (selectedSkill?.id === skill.id) {
          setSelectedSkill(null);
        }
        await loadSkills(false);
      } catch (deleteError) {
        setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
      }
    },
    [
      activeWorkspaceIdentity,
      activeWorkspacePath,
      confirmDialog,
      intl,
      loadSkills,
      selectedSkill,
      skillsService,
      orvletSessionService,
    ],
  );

  const scopedProviderSkills = useMemo(() => {
    const allProviderSkills = filterSkillsForProvider(skills, ORVLET_AGENT_PROVIDER);
    const pluginStoreMatchesTarget =
      (pluginWorkspaceIdentity?.trim() || pluginWorkspacePath || "") ===
        (activeWorkspaceIdentity?.trim() || activeWorkspacePath || "") &&
      pluginConfigScope === scopeFilter;
    return selectSkillsForScope(
      allProviderSkills,
      pluginStoreMatchesTarget ? selectPluginsForScope(plugins, installedPlugins, scopeFilter) : [],
      scopeFilter,
    );
  }, [
    activeWorkspaceIdentity,
    activeWorkspacePath,
    installedPlugins,
    pluginWorkspaceIdentity,
    pluginWorkspacePath,
    pluginConfigScope,
    plugins,
    scopeFilter,
    skills,
  ]);
  const groupedSkills = useMemo(
    () => groupSkillsByPlugin(scopedProviderSkills, query),
    [query, scopedProviderSkills],
  );
  const skillSourceGroups = useMemo(() => {
    return groupScopedSkillsBySource(
      [...groupedSkills.local, ...groupedSkills.plugin],
      scopeFilter === "user"
        ? intl.formatMessage({ id: "settings.scope.user" })
        : workspaceLabel || intl.formatMessage({ id: "settings.scope.workspace" }),
    );
  }, [groupedSkills.local, groupedSkills.plugin, intl, scopeFilter, workspaceLabel]);
  const filteredSkillCount = groupedSkills.local.length + groupedSkills.plugin.length;
  const hasEmptySearchResult = Boolean(query.trim()) && filteredSkillCount === 0;
  const directInstalledSkillCount = scopedProviderSkills.filter(
    (skill) => skill.scope !== "plugin",
  ).length;
  const hideInstalledGroup = Boolean(query.trim()) && groupedSkills.local.length === 0;
  const pluginIconItemById = useMemo(
    () =>
      new Map(
        plugins.map((plugin) => [
          plugin.id,
          { name: plugin.name, listing: pluginListingById.get(plugin.id) },
        ]),
      ),
    [pluginListingById, plugins],
  );
  useEffect(() => {
    onVisibleCountChange?.(filteredSkillCount);
  }, [filteredSkillCount, onVisibleCountChange]);
  const handleCreateSkill = async () => {
    if (pendingCreation.current || !activeWorkspacePath || !projectionMatchesTarget || !targetServiceResolution.rpcReady || !onCreateTask) {
      return;
    }
    const request = Symbol();
    pendingCreation.current = request;
    setCreatingSkill(true);
    const workspace = {
      workspacePath: activeWorkspacePath,
      ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
      ...(targetServiceResolution.remoteSessionId ? { remoteSessionId: targetServiceResolution.remoteSessionId } : {}),
    };
    // The draft catalog applies workspace plugin policy. Settings also shows files outside that catalog.
    let candidates: OrvletSkillReferenceCatalogEntry[] = [];
    try {
      const catalog = await targetServiceResolution.services.orvletAgentService.getSkillReferenceCatalog(workspace);
      if (catalog.authority === "workspace") candidates = catalog.skills;
    } catch {
      // A draft remains available as a plain request when the workspace catalog cannot be read.
    }
    if (pendingCreation.current !== request) return;
    pendingCreation.current = null;
    setCreatingSkill(false);
    const [creator] = getEnabledSkillMentionItems(
      candidates.filter((skill) => skill.name.trim().toLowerCase() === "skill-creator"),
      ORVLET_AGENT_PROVIDER,
      locale,
    );
    const prompt = intl.formatMessage({
      id: scopeFilter === "user" ? "settings.skills.create.personalPrompt" : "settings.skills.create.projectPrompt",
    });
    onCreateTask({
      provider: ORVLET_AGENT_PROVIDER,
      targetWorkspace: { ...workspace, ...(remoteTarget ? { remoteTarget } : {}) },
      initialPrompt: creator ? `${creator.markdown} ${prompt} ` : `${prompt} `,
      ...(creator ? { initialPromptMention: creator } : {}),
    });
  };

  const detailSkill = selectedSkill
    ? (skills.find((skill) => skill.id === selectedSkill.id) ?? selectedSkill)
    : null;
  const selectedSkillPublishedAt = formatSkillPublishedAt(detailSkill?.metadata?.publishedAt);
  const openSkillFilePath = useCallback(
    async (path: string) => {
      const result = await platform.openInFileManager(path);
      if (!result.success) {
        toast(intl.formatMessage({ id: "appHeader.openInFileManagerFailed" }));
      }
    },
    [intl, platform],
  );

  // Count diagnostics separately by severity so warnings and errors are clearly distinguished.
  const diagnosticErrorCount = diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  ).length;
  const diagnosticWarningCount = diagnostics.length - diagnosticErrorCount;
  const diagnosticsSummary =
    diagnostics.length > 0
      ? intl.formatMessage(
          { id: "settings.skills.diagnostics.summary" },
          {
            errorCount: String(diagnosticErrorCount),
            warningCount: String(diagnosticWarningCount),
          },
        )
      : "";
  const latestCopyTarget = useRef(activeSkillTargetKey);
  latestCopyTarget.current = activeSkillTargetKey;
  const copyInFlight = useRef(false);
  const [copying, setCopying] = useState(false);
  const handleCopyToCommon = async (skill: SkillSummary, destination: string) => {
    if (!activeWorkspacePath || copyInFlight.current) return;
    copyInFlight.current = true;
    setCopying(true);
    try {
      const confirmed = await confirmDialog({
        title: "Copy skill to this project's common directory?",
        description: `From ${skill.path}\nTo ${destination}`,
        confirmLabel: "Copy skill",
      });
      if (!confirmed || latestCopyTarget.current !== activeSkillTargetKey) return;
      await skillsService.copyToCommon({
        workspacePath: activeWorkspacePath,
        workspaceIdentity: activeWorkspaceIdentity,
        skillId: skill.id,
      });
      await invalidateDeferredDraftSessionForSkillChange({
        orvletSessionService,
        workspacePath: activeWorkspacePath,
        workspaceIdentity: activeWorkspaceIdentity,
        reason: "settings-skill-copy",
      });
      await Promise.all([
        ...(latestCopyTarget.current === activeSkillTargetKey ? [loadSkills(false)] : []),
        refreshSharedSkillStoreForCurrentWorkspace(),
      ]);
      toast("Copied the skill to this project's common directory.");
    } catch {
      toast("Could not copy the skill. Check whether the destination already exists.", { variant: "warning" });
    } finally {
      copyInFlight.current = false;
      setCopying(false);
    }
  };

  const renderSkillRow = (skill: SkillSummary) => {
    const destination = targetServiceResolution.rpcReady && projectionMatchesTarget
      ? projectSkillCopyDestination(skill, activeWorkspacePath)
      : null;
    const pluginIconItem = skill.pluginId
      ? pluginIconItemById.get(skill.pluginId)
      : skill.pluginName
        ? {
            name: skill.pluginName,
            listing: resolveUniquePluginListingByName(availablePlugins, skill.pluginName),
          }
        : undefined;
    return (
      <div
        key={skill.id}
        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-hover"
      >
        {skill.scope === "plugin" && pluginIconItem ? (
          <PluginStoreAvatar item={pluginIconItem} className="size-9 bg-background" />
        ) : (
          <div
            className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-foreground-subtle"
            aria-hidden="true"
          >
            <WandSparkles className="size-4" />
          </div>
        )}
        <div
          role="button"
          tabIndex={0}
          className="min-w-0 cursor-default rounded-md outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          onClick={() => setSelectedSkill(skill)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setSelectedSkill(skill);
            }
          }}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate text-ui-base font-medium text-foreground" title={skill.name}>
              {skill.name}
            </span>
          </div>
          <div className="mt-0.5 truncate text-ui-sm text-foreground-subtle" title={skill.description || undefined}>
            {skill.description ||
              intl.formatMessage({
                id: "settings.skills.noDescription",
              })}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {skill.scope === "plugin" ? null : (
            <>
              {destination ? (
                <Button type="button" variant="outline" size="sm" disabled={copying}
                  onClick={() => void handleCopyToCommon(skill, destination)}>
                  Copy to common
                </Button>
              ) : null}
              <Switch
                checked={skill.enabled}
                onCheckedChange={(checked) => {
                  void setEnabled(skill.id, checked);
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-foreground-subtle hover:bg-destructive/10 hover:text-destructive"
                aria-label={intl.formatMessage({ id: "common.delete" })}
                title={intl.formatMessage({ id: "common.delete" })}
                onClick={() => void handleDeleteSkill(skill)}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderSkillList = (groupSkills: SkillSummary[]) => (
    // Flat rows (DESIGN.md "Page shell"): hairlines between skills, no filled panel around them.
    groupSkills.length > 0 ? <SectionRows>{groupSkills.map((skill) => renderSkillRow(skill))}</SectionRows> : null
  );

  const skillHeaderActions = (
    <SettingsResourceHeaderActions
      onRefresh={() => void Promise.all([refresh(), refreshSharedSkillStoreForCurrentWorkspace()])}
      onImport={() => setImportDialogOpen(true)}
      onNew={() => void handleCreateSkill()}
      newDisabled={!activeWorkspacePath || !onCreateTask || creatingSkill}
      importDisabled={!capability?.userScopeAvailable}
      importActionId="settings.skills.import.open"
      newActionId="settings.skills.create.open"
      newLabel={intl.formatMessage({ id: "settings.skills.create.open" })}
    />
  );
  const remoteSyncAction = connectedRemoteSyncTarget ? (
    <ControlHintTooltip title={intl.formatMessage({ id: "settings.skills.remoteSync.open" })}>
      <Button
        type="button"
        variant="outline"
        size="icon-lg"
        aria-label={intl.formatMessage({
          id: "settings.skills.remoteSync.open",
        })}
        onClick={() => setRemoteSkillSyncOpen(true)}
      >
        <UploadCloud className="size-3.5" aria-hidden="true" />
      </Button>
    </ControlHintTooltip>
  ) : null;

  return (
    <div className="space-y-4">
      {/* Independence Skills The details of the division are the flash window, not part of page-level navigation; only the plug-in container needs to report the detail level. */}
      {reportDetailBreadcrumb && detailSkill ? (
        <SettingsBreadcrumbReporter
          items={
            showMarketplaceBreadcrumb
              ? [
                  {
                    label: intl.formatMessage({ id: "settings.plugins.title" }),
                    onSelect: () => setSelectedSkill(null),
                  },
                  { label: detailSkill.name },
                ]
              : [{ label: detailSkill.name }]
          }
          onSectionSelect={
            showMarketplaceBreadcrumb && onOpenPluginStore
              ? onOpenPluginStore
              : () => setSelectedSkill(null)
          }
        />
      ) : null}
      {skillsService.inspectSkillImport && !remoteSessionId ? (
        <div className="flex justify-end">
          <Button type="button" variant="outline" data-testid="skill-import-open" onClick={() => setSkillImportOpen(true)}>
            Add from folder, zip or URL…
          </Button>
          <SkillImportDialog
            open={skillImportOpen}
            onOpenChange={setSkillImportOpen}
            service={skillsService}
            onInstalled={() => void refresh()}
          />
        </div>
      ) : null}
      {remoteSyncAction ? <div className="flex justify-end">{remoteSyncAction}</div> : null}
      {/* Skill suggestions after long tasks (specs/skill-suggestions.md); a local Host setting. */}
      {!detailSkill && !remoteSessionId ? <SkillSuggestionSettings /> : null}

      {connectedRemoteSyncTarget ? (
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.skills.remoteContext" },
            { target: remoteSkillSyncTargetLabel },
          )}
        </p>
      ) : null}

      {targetServiceResolution.rpcReady && diagnostics.length > 0 ? (
        <div className="overflow-hidden rounded-lg bg-amber-500/10 text-ui-base text-foreground">
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
            onClick={() => setDiagnosticsOpen((prev) => !prev)}
            aria-expanded={diagnosticsOpen}
            aria-label={
              diagnosticsOpen
                ? intl.formatMessage({
                    id: "settings.skills.diagnostics.collapse",
                  })
                : intl.formatMessage({
                    id: "settings.skills.diagnostics.expand",
                  })
            }
          >
            {diagnosticsOpen ? (
              <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <AlertTriangle className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            <span className="flex-1 truncate font-medium">{diagnosticsSummary}</span>
          </button>
          {diagnosticsOpen ? (
            <ul className="space-y-1 border-t border-amber-500/30 px-3 py-2">
              {diagnostics.map((diagnostic, index) => (
                <li
                  key={`${diagnostic.code}-${diagnostic.path ?? "no-path"}-${index}`}
                  className="min-w-0"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span
                      className={
                        diagnostic.severity === "error"
                          ? "shrink-0 text-ui-sm font-medium text-destructive"
                          : "shrink-0 text-ui-sm font-medium text-amber-500"
                      }
                    >
                      {diagnostic.severity}
                    </span>
                    <span className="font-medium text-foreground">
                      {renderDiagnosticCodeLabel(diagnostic.code)}
                    </span>
                    {diagnostic.skillName ? (
                      <span className="text-foreground-subtle">· {diagnostic.skillName}</span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 break-words text-foreground-subtle">
                    {diagnostic.message}
                  </div>
                  {diagnostic.path ? (
                    <div className="mt-0.5 break-all font-mono text-ui-xs text-foreground-subtle">
                      {diagnostic.path}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {targetServiceResolution.rpcReady && !capability?.userScopeAvailable ? (
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.skills.userScopeDesktopOnly" })}
        </p>
      ) : null}

      {targetServiceResolution.rpcReady && error ? (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-ui-base text-destructive">
          {error}
        </div>
      ) : null}

      {!targetServiceResolution.rpcReady ? (
        <PluginLoadingState label={intl.formatMessage({ id: "common.connecting" })} />
      ) : loading || !projectionMatchesTarget ? (
        <PluginLoadingState label={intl.formatMessage({ id: "common.loading" })} />
      ) : hasEmptySearchResult ? (
        <PluginSearchEmptyState
          label={intl.formatMessage({
            id: "settings.plugin.skills.searchEmpty",
          })}
        />
      ) : (
        <div className="space-y-6">
          <section className={hideInstalledGroup ? "hidden" : "space-y-4"}>
            <div data-skills-plugin-direct-actions="true">
              <SettingsResourceGroupHeader
                actions={skillHeaderActions}
                // The page header already shows the total; repeat a count only when plugin groups follow.
                count={
                  skillSourceGroups.some((group) => group.id.startsWith("plugin:"))
                    ? groupedSkills.local.length
                    : undefined
                }
                title={intl.formatMessage({
                  id: "settings.plugin.skills.installed",
                })}
              />
            </div>
            {groupedSkills.local.length > 0 ? (
              renderSkillList(groupedSkills.local)
            ) : directInstalledSkillCount === 0 && !query.trim() ? (
              <PluginInstallEmptyState
                title={intl.formatMessage({
                  id: "settings.plugin.skills.emptyInstalledTitle",
                })}
                description={intl.formatMessage({
                  id: "settings.plugin.skills.emptyInstalledDescription",
                })}
              />
            ) : null}
          </section>
          {skillSourceGroups
            .filter((group) => group.id.startsWith("plugin:"))
            .map((group) => (
              <section key={group.id} className="space-y-4">
                <SettingsResourceGroupHeader
                  count={group.skills.length}
                  title={resolvePluginDisplayName(
                    {
                      name: group.label,
                      listing:
                        (group.pluginId ? pluginListingById.get(group.pluginId) : undefined) ??
                        resolveUniquePluginListingByName(availablePlugins, group.label),
                    },
                    locale,
                  )}
                />
                {renderSkillList(group.skills)}
              </section>
            ))}
        </div>
      )}
      <Dialog
        open={selectedSkill !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedSkill(null);
          }
        }}
      >
        <DialogContent className="max-h-[min(80vh,640px)] max-w-xl overflow-hidden p-0">
          {detailSkill ? (
            <div className="flex min-h-0 flex-col">
              <DialogHeader className="border-b border-popover-border px-4 pt-4 pb-3">
                <DialogTitle className="truncate pr-8 text-ui-lg">{detailSkill.name}</DialogTitle>
              </DialogHeader>
              <div className="min-h-0 space-y-4 overflow-auto px-4 py-5">
                <div className="grid gap-1.5">
                  <div className="text-ui-base font-medium text-foreground">
                    {intl.formatMessage({
                      id: "settings.skills.detail.description",
                    })}
                  </div>
                  <div className="max-h-40 overflow-auto whitespace-pre-wrap text-ui-base/relaxed text-foreground-subtle">
                    {detailSkill.description ||
                      intl.formatMessage({
                        id: "settings.skills.noDescription",
                      })}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-x-6 gap-y-3">
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.scope",
                    })}
                    value={renderScopeLabel(detailSkill)}
                  />
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.status",
                    })}
                    value={
                      detailSkill.enabled
                        ? intl.formatMessage({
                            id: "settings.skills.detail.enabled",
                          })
                        : intl.formatMessage({
                            id: "settings.skills.detail.disabled",
                          })
                    }
                  />
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.version",
                    })}
                    value={detailSkill.metadata?.version}
                    mono
                  />
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.slug",
                    })}
                    value={detailSkill.metadata?.slug}
                    mono
                  />
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.publishedAt",
                    })}
                    value={selectedSkillPublishedAt}
                    mono
                  />
                  <SkillDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.ownerId",
                    })}
                    value={detailSkill.metadata?.ownerId}
                    mono
                    className="col-span-2"
                  />
                  <SkillPathDetailField
                    label={intl.formatMessage({
                      id: "settings.skills.detail.path",
                    })}
                    path={detailSkill.path}
                    openLabel={intl.formatMessage({
                      id: "settings.skills.detail.openPath",
                    })}
                    onOpen={() => void openSkillFilePath(detailSkill.path)}
                  />
                </div>
                {activeWorkspacePath ? (
                  <SkillMcpDependencies
                    workspacePath={activeWorkspacePath}
                    workspaceIdentity={activeWorkspaceIdentity}
                    skillId={detailSkill.id}
                    skillsService={skillsService}
                    mcpSyncService={mcpSyncService}
                    rpcReady={targetServiceResolution.rpcReady}
                    onManage={(scope) => {
                      setSelectedSkill(null);
                      setPendingSettingsPluginIntent("mcps", {
                        scopeKey:
                          scope === "user"
                            ? "user"
                            : activeWorkspaceIdentity?.trim() || activeWorkspacePath,
                      });
                    }}
                  />
                ) : null}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
      <SkillsImportDialog
        open={importDialogOpen && targetServiceResolution.rpcReady}
        workspacePath={activeWorkspacePath}
        workspaceIdentity={activeWorkspaceIdentity}
        settingsSyncService={targetServiceResolution.services.settingsSyncService}
        onOpenChange={setImportDialogOpen}
        onImported={async () => {
          await invalidateDeferredDraftSessionForSkillChange({
            orvletSessionService,
            workspacePath: activeWorkspacePath,
            workspaceIdentity: activeWorkspaceIdentity,
            reason: "settings-skill-import",
          });
          await refresh();
        }}
      />
      <RemoteSyncDialogs
        canSyncSkills={Boolean(
          targetServiceResolution.rpcReady && connectedRemoteSyncTarget && activeWorkspacePath,
        )}
        canSyncMcp={false}
        skillOpen={remoteSkillSyncOpen && targetServiceResolution.rpcReady}
        mcpOpen={false}
        onSkillOpenChange={setRemoteSkillSyncOpen}
        onMcpOpenChange={() => {}}
        localSkillSyncService={baseServices.skillSyncService}
        remoteSkillSyncService={skillSyncService}
        remoteTarget={connectedRemoteSyncTarget}
        skillWorkspacePath={activeWorkspacePath ?? ""}
        mcpWorkspacePath=""
        workspaceIdentity={activeWorkspaceIdentity}
        onSkillsSynced={async () => {
          await invalidateDeferredDraftSessionForSkillChange({
            orvletSessionService,
            workspacePath: activeWorkspacePath,
            workspaceIdentity: activeWorkspaceIdentity,
            reason: "settings-remote-skill-sync",
          });
          await Promise.all([refresh(), refreshSharedSkillStoreForCurrentWorkspace()]);
        }}
        onMcpSynced={() => {}}
      />
    </div>
  );
}
