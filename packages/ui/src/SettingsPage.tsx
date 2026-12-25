import {
  AuditLogSection,
  BrowserSettingsSection,
  CodeMapSection,
  ComputerUseSection,
  ConnectorsSection,
  DecisionPlaygroundSection,
  EvaluationsSection,
  KnowledgeSection,
  MemorySettingsSection,
  MessagingChannelsSection,
  ModelComparisonsSection,
  RemoteControlSection,
  SidecarsSection,
  VoiceSection,
  WorkspaceFileSearchSection,
  AutoTuneLabSection,
  CodingAgentsSection,
  EnvironmentsSection,
  GitSettingsSection,
  HooksSection,
  InstructionsRulesSection,
  LocalModelsSection,
  ModelLibrarySection,
  ModelProviderSection,
  PluginsSection,
  PrivacyNetworkSection,
  SecretsSection,
  ShortcutSettingsSection,
  SubagentsSection,
  WebSearchSection,
  AdvancedSection,
  AppCliSection,
  CommandSandboxSection,
  DataStorageSection,
  DiagnosticsSection,
  DotSection,
  EngineApiSection,
  ExperimentalSection,
  ExtensionsSection,
  InsightsSection,
  LearnedShortcutsSection,
  McpAppsSection,
  MediaSection,
  SetupShareSection,
  WeightSpaceSection,
  AgentBehaviorSection,
  AgentsOverviewSection,
  AutoFormatSettingsCard,
  CommandLineSection,
  FilesFolderSection,
  FolderTrustSettingsCard,
  GitCheckpointSettingsCard,
  MigrationSection,
  PersonalizationSection,
  ProjectFoldersSection,
  SecurityHookCard,
  SkillCuratorCard,
  SourceControlAccountsSection,
  WhatsNewSection,
  WorkspaceDependenciesSection,
  BackgroundTerminalsGroup,
  TerminalReplaySettingsGroup,
  TerminalRuntimeSettingsGroup,
  TerminalShellProfilesSettings,
  TerminalWorkbenchSettingsGroup,
  UsageStatsSection,
  WorkspaceLookasideSettingsGroup,
} from "@/settings/lazySettingsSections.js";
import { SettingsOpenWorkspaceContext } from "@/settings/SettingsOpenWorkspaceContext.js";
/* oxlint-disable eslint(max-lines) */
import { PageShell } from "@/components/ui/page-shell.js";
import { OptionalEngineNoticeProvider } from "@/settings/OptionalEngineNotice.js";
import { DesktopWindowFrame } from "@/DesktopWindowFrame.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getPathLeaf } from "@/lib/path.js";
import {
  addPendingSettingsSectionListener,
  clearPendingSettingsPluginOrigin,
  clearPendingSettingsPluginScopeKey,
  consumeInitialSettingsSection,
  consumePendingSettingsModelProviderTarget,
  consumePendingSettingsPluginOrigin,
  consumePendingSettingsPluginScopeKey,
  consumePendingSettingsPluginTab,
  resolveSettingsSection,
  writeLastSettingsSectionPreference,
  type SettingsModelProviderTarget,
} from "@/lib/settingsNavigation.js";
import { AutomationTriggerSettings } from "@/settings/AutomationTriggerSettings.js";
import { ConnectedWikiSurface } from "@/settings/repo-wiki/WikiSurface.js";
import { requestOpenUsageChip } from "@/lib/usageChipRequest.js";
import { requestOpenTerminalSettings } from "@/lib/terminalSettingsRequest.js";
import { runSettingsSave, type SettingsSaveSurface } from "@/settings/settingsSave.js";
import { newLayoutLandingSection } from "@/lib/settingsRedirects.js";
import {
  SettingsBreadcrumbProvider,
  SettingsHeaderBreadcrumb,
  type SettingsBreadcrumbItem,
} from "@/settings/SettingsHeaderBreadcrumb.js";
import {
  SettingsPageAnchors,
  useSettingsPageIndex,
} from "@/settings/SettingsPageIndex.js";
import { SettingsIndexList } from "@/settings/SettingsIndexList.js";
import { SettingsPageHeaderActionsProvider } from "@/settings/SettingsPageHeaderActions.js";
import { installSettingsEscapeRevert } from "@/settings/settingsEscapeRevert.js";
import { ManagedPolicyNotice } from "@/settings/ManagedPolicyNotice.js";
import { SettingsFileUnreadableBanner } from "@/settings/SettingsFileUnreadableBanner.js";
import { SettingsEssentials } from "@/settings/SettingsEssentials.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import type { Theme } from "@/useTheme.js";
import type {
  OrvletInteractionBehavior,
} from "@orvlet/shared";
import {
  resolveAskUserQuestionAutoResolutionEnabled,
  testId,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
} from "@orvlet/shared";
import { WindowBar } from "@/app-shell/WindowBar.js";
import {
  filterSettingsNavGroups,
  isEditableKeyTarget,
  resolveSidebarShortcutIndex,
} from "@/settings/settingsSidebarFilter.js";
import { ArrowLeft, Cpu, Info, Keyboard, List, Palette, Search, Settings2, ShieldCheck, Star, Wrench, X, type LucideIcon } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";

import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { WorkspaceHelpMenuButton } from "@/WorkspaceHelpMenuButton.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { cn } from "@/components/lib/utils.js";
import { useSelectDirectory } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useDataBaseDirUpdate, useLocalSettingsUpdate, useSettings } from "@/hooks/useSettingService.js";
import { AGENT_SECTION_IDS, isAgentSection, isCapabilitySection, isModelSection, settingsNavGroupsFor } from "@/settings/capabilitiesSheetModel.js";
import {
  type NewSettingsPage,
  NEW_SETTINGS_PAGES,
  NEW_PAGE_ENTRY_SECTIONS,
  resolveSettingsDeepLink,
  redirectsToUsageChip,
  redirectsToTerminalMenu,
  sectionsForNewPage,
} from "@/lib/settingsRedirects.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { resolveModelProviderConnectivityWorkspacePath } from "@/lib/modelProviderConnectivityTarget.js";
import { requestPluginStoreOpen } from "@/lib/pluginStoreNavigation.js";
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";
import { AppearanceSectionContent } from "./settingsCodePreview.js";
import {
  ConversationSettingsGroup,
  createSettingsPageConfig,
  GeneralSectionContent,
  resolveSettingsSectionForPlatform,
  TerminalSectionContent,
} from "./settingsPageHelpers.js";

const NEW_PAGE_LABEL_IDS: Record<NewSettingsPage, string> = {
  general: "settings.newLayout.page.general",
  appearance: "settings.newLayout.page.appearance",
  privacy: "settings.newLayout.page.privacy",
  keyboard: "settings.newLayout.page.keyboard",
  advanced: "settings.newLayout.page.advanced",
  about: "settings.newLayout.page.about",
};
const NEW_PAGE_ICONS: Record<NewSettingsPage, LucideIcon> = {
  general: Settings2,
  appearance: Palette,
  privacy: ShieldCheck,
  keyboard: Keyboard,
  advanced: Wrench,
  about: Info,
};

function SettingsSidebarButton({
  icon: Icon,
  label,
  active,
  children,
  className,
  ...buttonProps
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  children?: ReactNode;
  className?: string;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...buttonProps}
      type={buttonProps.type ?? "button"}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group/settings-nav flex h-7 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors",
        // Tonal selected surface only (DESIGN.md:637): sub-navigation sits on bg-background with tonal --color-selected, no raised sidebar card.
        active
          ? "bg-selected font-medium text-foreground"
          : "text-foreground hover:bg-hover hover:text-foreground",
        className,
      )}
    >
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center",
          active ? "text-foreground" : "text-foreground-subtle group-hover/settings-nav:text-foreground",
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        {children ?? <span className="truncate text-ui-base">{label}</span>}
      </span>
    </button>
  );
}

export function SettingsPage({
  isDesktop,
  isMacDesktop,
  captionWorkspacePath,
  onBack,
  onCreateTask,
  embedded = false,
  onOpenWorkspace,
  allowOpenWorkspace,
}: {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  captionWorkspacePath?: string | null;
  onBack?: () => void;
  /** Rendered inside the workspace shell's content column (the app sidebar stays); otherwise the page owns the window. */
  embedded?: boolean;
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onOpenWorkspace?: () => void;
  allowOpenWorkspace?: boolean;
}) {
  const { intl } = useOrvletIntl();
  // Every page-level save reports its failure once (specs/settings-structure.md, "Saving settings").
  const runSettingsActionAsync = useCallback(
    <T,>(options: { operation: () => Promise<T>; surface?: SettingsSaveSurface }) =>
      runSettingsSave({ ...options, formatMessage: intl.formatMessage }),
    [intl],
  );
  const settingsNavRef = useRef<HTMLElement | null>(null);
  const settingsMainRef = useRef<HTMLElement | null>(null);
  const settingsSectionContentRef = useRef<HTMLDivElement | null>(null);
  const [pageHeaderActionsEl, setPageHeaderActionsEl] = useState<HTMLDivElement | null>(null);
  const settingsNavEdges = useScrollEdges(settingsNavRef);
  // The content column keeps native scrolling and a stable gutter; it does not fade its text at the edges.
  // Escape in a free-text field reverts it instead of closing a dialog around it (specs/settings-text-inputs.md).
  useEffect(
    () =>
      installSettingsEscapeRevert(
        document,
        (field) =>
          Boolean(settingsMainRef.current?.contains(field)) ||
          Boolean(field.closest('[role="dialog"], [role="alertdialog"]')),
      ),
    [],
  );
  // The control that opened Settings (the sidebar's Settings button, a menu item's owner); "Back to
  // workspace" returns focus there, or to the composer, instead of leaving it on the page body.
  const [focusBeforeSettings] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  // Opening Settings from a shortcut or menu leaves focus on the page body; move it to the current
  // section so keyboard and screen-reader users start in the navigation (specs/keyboard-navigation.md).
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      settingsNavRef.current
        ?.querySelector<HTMLElement>('[aria-current="page"]')
        ?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const { settingsSectionGroups: allSettingsSectionGroups, settingsSections } = useMemo(
    () =>
      createSettingsPageConfig({
        isDesktop: Boolean(isDesktop),
        isMacDesktop: Boolean(isMacDesktop),
      }),
    [isDesktop, isMacDesktop],
  );
  const platform = usePlatform();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => {
    const initialSection = consumeInitialSettingsSection("general");
    const visibleInitialSection = resolveSettingsSectionForPlatform(
      initialSection,
      settingsSections,
    );
    // On first mount the settings page should also write the current default entry; otherwise the user opens it and immediately leaves,
    // and next time it may still fall back to the old default entry because there is no preference record.
    writeLastSettingsSectionPreference(visibleInitialSection);
    return visibleInitialSection;
  });
  const [pluginTab, setPluginTab] = useState(() => consumePendingSettingsPluginTab());
  const [pluginNavigationOrigin, setPluginNavigationOrigin] = useState(() =>
    consumePendingSettingsPluginOrigin(),
  );
  const [pluginScopeKey, setPluginScopeKey] = useState(() =>
    consumePendingSettingsPluginScopeKey(),
  );
  const [settingsSectionNavigationVersion, setSettingsSectionNavigationVersion] = useState(0);
  // The A–Z settings index (specs/feature-discoverability.md) replaces the section body while open.
  const [settingsIndexOpen, setSettingsIndexOpenState] = useState(false);
  // Essentials (specs/settings-structure.md) is a view like the index: per visit, never the stored last section.
  const [settingsEssentialsOpen, setSettingsEssentialsOpen] = useState(false);
  const setSettingsIndexOpen = useCallback((open: boolean) => {
    setSettingsIndexOpenState(open);
    if (open) setSettingsEssentialsOpen(false);
  }, []);
  const openSettingsEssentials = useCallback(() => {
    setSettingsIndexOpenState(false);
    setSettingsEssentialsOpen(true);
  }, []);
  const settingsViewOpen = settingsIndexOpen || settingsEssentialsOpen;
  useEffect(() => {
    // React Strict Mode runs the state initializer twice; set source and scopeKey, then clean it up once it completes.
    // The Marketplace only shows the user what is installed; Workspace keeps switching into the configuration layer via the settings page itself.
    clearPendingSettingsPluginOrigin();
    clearPendingSettingsPluginScopeKey();
  }, []);
  const [settingsBreadcrumbItems, setSettingsBreadcrumbItems] = useState<
    readonly SettingsBreadcrumbItem[]
  >([]);
  const interfaceMode = useOrvletStore((state) => state.interfaceMode);
  const setInterfaceMode = useOrvletStore((state) => state.setInterfaceMode);
  const theme = useOrvletStore((state) => state.theme);
  const setTheme = useOrvletStore((state) => state.setTheme);
  const preferDimForSystemDark = useOrvletStore((state) => state.preferDimForSystemDark);
  const setPreferDimForSystemDark = useOrvletStore((state) => state.setPreferDimForSystemDark);
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const setCodePreviewSettings = useOrvletStore((state) => state.setCodePreviewSettings);
  const uiFontSizePx = useOrvletStore((state) => state.uiFontSizePx);
  const setUiFontSizePx = useOrvletStore((state) => state.setUiFontSizePx);
  const notificationEnabled = useOrvletStore((state) => state.notificationEnabled);
  const setNotificationEnabled = useOrvletStore((state) => state.setNotificationEnabled);
  const notificationSoundEnabled = useOrvletStore((state) => state.notificationSoundEnabled);
  const setNotificationSoundEnabled = useOrvletStore((state) => state.setNotificationSoundEnabled);
  const [initialModelProviderTarget] = useState(() => consumePendingSettingsModelProviderTarget());

  const [pendingModelProviderTarget, setPendingModelProviderTarget] = useState<
    SettingsModelProviderTarget | undefined
  >(() => initialModelProviderTarget);

  const requestOnboardingDialog = useOrvletStore((state) => state.requestOnboardingDialog);
  // Settings opens the import wizard directly; the dialog owns the request and clears it on consumption.
  const openExternalAgentImport = useCallback(
    () => requestOnboardingDialog("migration"),
    [requestOnboardingDialog],
  );
  const setActiveSettingsSection = useCallback(
    (section: SettingsSectionId, fallbackSection: SettingsSectionId = activeSection) => {
      setSettingsIndexOpen(false);
      setSettingsEssentialsOpen(false);
      const resolvedSection = resolveSettingsSection(section, fallbackSection);
      setActiveSection(resolvedSection);
      writeLastSettingsSectionPreference(resolvedSection);
    },
    [activeSection, setSettingsIndexOpen],
  );

  const handleOpenModelProviderSettings = useCallback(() => {
    setActiveSettingsSection("modelProvider");
  }, [setActiveSettingsSection]);
  const activeWorkspacePath = useTabStore((state) => state.activeWorkspacePath);
  const tabs = useTabStore((state) => state.tabs);
  const workspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  // Once Settings opens, activeTab becomes settings; reading identity from a locally captured activeTab will inevitably be lost.
  // Switch to reading the most recently activated workspace identity from tabStore, so plugin management stays consistent.
  const activeWorkspaceIdentity = useTabStore(
    (state) => state.activeWorkspaceIdentity ?? undefined,
  );
  const activeWorkspaceTab = useTabStore((state) => {
    const workspacePath = state.activeWorkspacePath;
    if (!workspacePath) {
      return null;
    }
    const workspaceIdentity = state.activeWorkspaceIdentity ?? undefined;
    const matchingTabs = state.tabs
      .filter(isWorkspaceTab)
      .filter((tab) => tab.workspacePath === workspacePath);
    return (
      matchingTabs.find((tab) =>
        workspaceIdentity ? tab.workspaceIdentity === workspaceIdentity : !tab.workspaceIdentity,
      ) ??
      matchingTabs[0] ??
      null
    );
  });
  const localModelProviderConnectivityWorkspacePath = useMemo(
    () =>
      resolveModelProviderConnectivityWorkspacePath({
        activeWorkspacePath,
        activeWorkspaceIdentity,
        activeWorkspaceTab,
        workspaceTabs,
      }),
    [activeWorkspaceIdentity, activeWorkspacePath, activeWorkspaceTab, workspaceTabs],
  );
  const isRemoteModelProviderWorkspace = Boolean(
    activeWorkspaceIdentity?.trim() ||
    activeWorkspaceTab?.remoteSessionId?.trim() ||
    activeWorkspaceTab?.remoteTarget,
  );
  const selectDirectory = useSelectDirectory();
  const localHostServices = useBaseWorkspaceServices();
  const activeWorkspaceServices = useWorkspaceServices(
    activeWorkspacePath,
    activeWorkspaceTab?.remoteSessionId,
    activeWorkspaceIdentity,
    activeWorkspaceTab?.remoteTarget,
  );
  const workspaceDependenciesManagedRuntimeService = activeWorkspacePath
    ? activeWorkspaceServices.workspaceDependenciesManagedRuntimeService
    : localHostServices.workspaceDependenciesManagedRuntimeService;
  const { settings: sharedSettings, update: updateSharedSettings } = useSettings();
  const updateLocalSettings = useLocalSettingsUpdate();
  const updateDataBaseDir = useDataBaseDirUpdate();
  // A saved deep link to a retired section opens its new home in the new layout (specs/ui-redesign.md, P0-2). It applies once,
  // when the layout setting first loads, so later clicks on the navigation are never redirected.
  const deepLinkRedirected = useRef(false);
  useEffect(() => {
    if (deepLinkRedirected.current || !sharedSettings) return;
    deepLinkRedirected.current = true;
    setActiveSection((current) =>
      resolveSettingsSectionForPlatform(
        isModelSection(current) ? current : newLayoutLandingSection(current),
        settingsSections,
      ),
    );
  }, [sharedSettings, settingsSections]);
  // Row P3-1: in the new layout the capability and model sheets use titled parent groups (oMLX / Osaurus pattern).
  const settingsSectionGroups = useMemo(
    () =>
      settingsNavGroupsFor(
        allSettingsSectionGroups,
        "new",
        activeSection,
        { capabilities: "settings.sidebar.group.capabilities", models: "settings.sidebar.group.models", agents: "settings.sheet.agents" },
      ),
    [activeSection, allSettingsSectionGroups],
  );
  const [sidebarFilterQuery, setSidebarFilterQuery] = useState("");
  const activeSheetKind = isModelSection(activeSection)
    ? "models"
    : isCapabilitySection(activeSection)
      ? "capabilities"
      : "settings";
  useEffect(() => {
    setSidebarFilterQuery("");
  }, [activeSheetKind]);
  const filteredSettingsSectionGroups = useMemo(
    () =>
      filterSettingsNavGroups(
        settingsSectionGroups,
        sidebarFilterQuery,
        (titleId) => intl.formatMessage({ id: titleId }),
      ),
    [intl, settingsSectionGroups, sidebarFilterQuery],
  );
  const flatSheetSections = useMemo(
    () => filteredSettingsSectionGroups.flatMap((group) => group.sections),
    [filteredSettingsSectionGroups],
  );
  useEffect(() => {
    if (activeSheetKind === "settings") return;
    const isMac = Boolean(isMacDesktop || (typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)));
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableKeyTarget(event.target)) return;
      const index = resolveSidebarShortcutIndex(event, isMac);
      if (index === null) return;
      const targetSection = flatSheetSections[index];
      if (!targetSection) return;
      event.preventDefault();
      setPluginNavigationOrigin(undefined);
      setSettingsSectionNavigationVersion((version) => version + 1);
      setActiveSettingsSection(targetSection.id);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeSheetKind, flatSheetSections, isMacDesktop, setActiveSettingsSection]);
  const memoryWorkspaceDisplayNames = useMemo(() => {
    const names = new Set<string>();
    // Memory Scope projects are opened in order to populate recentProjects in settings.json; opening in
    // Workspace-only projects that have not yet been persisted should not take up a slot in the most-recent-projects order.
    for (const path of sharedSettings?.recentProjects ?? []) {
      const name = getPathLeaf(path).trim();
      if (name) names.add(name);
    }
    for (const tab of workspaceTabs) {
      const name = tab.label.trim() || getPathLeaf(tab.workspacePath).trim();
      if (name) names.add(name);
    }
    return [...names];
  }, [sharedSettings?.recentProjects, workspaceTabs]);
  const memoryEnabled = sharedSettings?.memoryEnabled === true;
  const nativeSearchEnhancementsEnabled = sharedSettings?.nativeSearchEnhancementsEnabled !== false;
  const askUserQuestionAutoResolutionEnabled =
    resolveAskUserQuestionAutoResolutionEnabled(sharedSettings?.askUserQuestionAutoResolutionEnabled);
  const modelIoFullRetentionEnabled = sharedSettings?.modelIoFullRetentionEnabled === true;
  const [dataBaseDir, setDataBaseDir] = useState("");
  const [terminalInheritSystemProfile, setTerminalInheritSystemProfile] = useState(true);
  const [terminalFontFamily, setTerminalFontFamily] = useState("");
  const [terminalPredictiveEcho, setTerminalPredictiveEcho] = useState(true);
  const [httpProxy, setHttpProxy] = useState("");
  const [httpProxyNoProxy, setHttpProxyNoProxy] = useState("");
  const [httpProxyCaCertPath, setHttpProxyCaCertPath] = useState("");
  const [huggingFaceMirror, setHuggingFaceMirror] = useState("");
  const [httpProxySocks5, setHttpProxySocks5] = useState("");
  const [httpProxyPacUrl, setHttpProxyPacUrl] = useState("");
  const [httpProxyFollowSystem, setHttpProxyFollowSystem] = useState(false);
  const [httpProxyWpad, setHttpProxyWpad] = useState(false);
  const [embeddedBrowserAllowInsecureCertificates, setEmbeddedBrowserAllowInsecureCertificates] =
    useState(false);
  const [taskAutoArchiveEnabled, setTaskAutoArchiveEnabled] = useState(false);
  const [taskAutoArchiveOlderThanDays, setTaskAutoArchiveOlderThanDays] = useState(7);
  const [
    desktopChromiumHardwareAccelerationEnabled,
    setDesktopChromiumHardwareAccelerationEnabled,
  ] = useState(true);
  const [messageStreamShowTodos, setMessageStreamShowTodos] = useState(false);
  const [toolGroupingExploreEnabled, setToolGroupingExploreEnabled] = useState(true);
  const [toolGroupingTerminalEnabled, setToolGroupingTerminalEnabled] = useState(true);
  const [toolGroupingChangesEnabled, setToolGroupingChangesEnabled] = useState(false);
  const [orvletInteractionBehavior, setOrvletInteractionBehavior] =
    useState<OrvletInteractionBehavior>("queue");
  const [defaultHomeDir, setDefaultHomeDir] = useState("");
  const [hostPlatform, setHostPlatform] = useState("");

  useEffect(
    () =>
      addPendingSettingsSectionListener((section, detail) => {
        // If SettingsPage is already open when navigating from quick-pick entries (e.g. "Rules" or "MCP"),
        // the page does not remount. Listening to window intent events switches to the requested section immediately.
        setActiveSettingsSection(section, activeSection);
        // The settings entry is a routing boundary; even if it stays in the same section, the old New/Edit/Detail state must still be destroyed.
        setSettingsSectionNavigationVersion((version) => version + 1);

        if (resolveSettingsSection(section) === "plugin" && detail?.pluginTab) {
          setPluginTab(detail.pluginTab);
          setPluginNavigationOrigin(detail.pluginOrigin);
          setPluginScopeKey(detail.pluginScopeKey);
        } else if (resolveSettingsSection(section) !== "plugin") {
          setPluginNavigationOrigin(undefined);
        }
        if (
          resolveSettingsSection(section) === "mcp" ||
          resolveSettingsSection(section) === "skill"
        ) {
          setPluginScopeKey(detail?.pluginScopeKey);
        }
        if (section === "modelProvider" && detail?.modelProviderId) {
          setPendingModelProviderTarget({
            providerId: detail.modelProviderId,
          });
        }
      }),
    [activeSection, setActiveSettingsSection],
  );

  useEffect(() => {
    // The home directory and platform always belong to the local Host.
    localHostServices.systemService
      .info()
      .then((info) => {
        setDefaultHomeDir(info.homedir);
        setHostPlatform(info.platform);
      })
      .catch(() => {});
  }, [localHostServices.systemService]);

  useEffect(() => {
    if (!sharedSettings) {
      return;
    }
    setDataBaseDir(sharedSettings.dataBaseDir ?? "");
    setTerminalInheritSystemProfile(sharedSettings.terminalInheritSystemProfile ?? true);
    setTerminalFontFamily(sharedSettings.terminalFontFamily ?? "");
    setTerminalPredictiveEcho(sharedSettings.terminalPredictiveEcho !== false);
    setHttpProxy(sharedSettings.httpProxy ?? "");
    setHttpProxyNoProxy(sharedSettings.httpProxyNoProxy ?? "");
    setHttpProxyCaCertPath(sharedSettings.httpProxyCaCertPath ?? "");
    setHuggingFaceMirror(sharedSettings.huggingFaceMirror ?? "");
    setHttpProxySocks5(sharedSettings.httpProxySocks5 ?? "");
    setHttpProxyPacUrl(sharedSettings.httpProxyPacUrl ?? "");
    setHttpProxyFollowSystem(sharedSettings.httpProxyFollowSystem === true);
    setHttpProxyWpad(sharedSettings.httpProxyWpad === true);
    setEmbeddedBrowserAllowInsecureCertificates(
      sharedSettings.embeddedBrowserAllowInsecureCertificates ?? false,
    );
    setTaskAutoArchiveEnabled(sharedSettings.taskAutoArchiveEnabled ?? false);
    setTaskAutoArchiveOlderThanDays(sharedSettings.taskAutoArchiveOlderThanDays ?? 7);
    setDesktopChromiumHardwareAccelerationEnabled(
      sharedSettings.desktopChromiumHardwareAccelerationEnabled ?? true,
    );
    setMessageStreamShowTodos(sharedSettings.messageStreamShowTodos ?? false);
    setToolGroupingExploreEnabled(sharedSettings.toolGroupingExploreEnabled ?? true);
    setToolGroupingTerminalEnabled(sharedSettings.toolGroupingTerminalEnabled ?? true);
    setToolGroupingChangesEnabled(sharedSettings.toolGroupingChangesEnabled ?? false);
    setOrvletInteractionBehavior(sharedSettings.orvletInteractionBehavior ?? "queue");
  }, [sharedSettings]);
  const handleTerminalInheritSystemProfileChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateLocalSettings({ terminalInheritSystemProfile: enabled }),
      });
      if (!saved.ok) return;
      setTerminalInheritSystemProfile(enabled);
    },
    [updateLocalSettings, runSettingsActionAsync],
  );
  const handleTerminalFontFamilyChange = useCallback(
    async (fontFamily: string) => {
      const normalizedFontFamily = fontFamily.trim();
      await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({ terminalFontFamily: normalizedFontFamily }),
        surface: "field",
      });
      setTerminalFontFamily(normalizedFontFamily);
    },
    [updateLocalSettings, runSettingsActionAsync],
  );
  const handleTerminalPredictiveEchoChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateLocalSettings({ terminalPredictiveEcho: enabled }),
      });
      if (!saved.ok) return;
      setTerminalPredictiveEcho(enabled);
    },
    [updateLocalSettings, runSettingsActionAsync],
  );
  const handleNativeSearchEnhancementsEnabledChange = useCallback(
    async (enabled: boolean) => {
      await runSettingsActionAsync({
        operation: () => updateSharedSettings({ nativeSearchEnhancementsEnabled: enabled }),
      });
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleAskUserQuestionAutoResolutionEnabledChange = useCallback(
    async (enabled: boolean) => {
      await runSettingsActionAsync({
        operation: () => updateSharedSettings({ askUserQuestionAutoResolutionEnabled: enabled }),
      });
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleModelIoFullRetentionEnabledChange = useCallback(
    async (enabled: boolean) => {
      await runSettingsActionAsync({
        operation: () => updateSharedSettings({ modelIoFullRetentionEnabled: enabled }),
      });
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleMemoryEnabledChange = useCallback(
    async (enabled: boolean) => {
      await runSettingsActionAsync({
        operation: () => updateSharedSettings({ memoryEnabled: enabled }),
      });
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleHttpProxyChange = useCallback(
    async (proxy: string) => {
      const normalizedProxy = proxy.trim();
      await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({
            // Bugfix: RPC will be abandoned undefined; The cleansing agent must send the empty string and remove the old fields from the service layer.
            httpProxy: normalizedProxy,
          }),
        surface: "field",
      });
      setHttpProxy(normalizedProxy);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleHttpProxyNoProxyChange = useCallback(
    async (noProxy: string) => {
      const normalizedNoProxy = noProxy
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean)
        .join(",");
      await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({
            // Bugfix: clear No Proxy It must be empty, otherwise the old circumventing rules will continue to affect the next start.
            httpProxyNoProxy: normalizedNoProxy,
          }),
        surface: "field",
      });
      setHttpProxyNoProxy(normalizedNoProxy);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleHttpProxyCaCertPathChange = useCallback(
    async (caCertPath: string) => {
      const normalizedCaCertPath = caCertPath.trim();
      await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({
            // Bugfix: Clean customization CA It must be empty, otherwise old NODE_EXTRA_CA_CERTS The path will remain.
            httpProxyCaCertPath: normalizedCaCertPath,
          }),
        surface: "field",
      });
      setHttpProxyCaCertPath(normalizedCaCertPath);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  // Row 2464: an opt-in mirror for model file downloads; the engine reads it when it starts.
  const handleHuggingFaceMirrorChange = useCallback(
    async (mirror: string) => {
      const normalized = mirror.trim();
      await runSettingsActionAsync({
        operation: () => updateLocalSettings({ huggingFaceMirror: normalized }),
        surface: "field",
      });
      setHuggingFaceMirror(normalized);
      toast(intl.formatMessage({ id: "settings.huggingFaceMirrorSavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  // Row 1909 (specs/network-proxy.md): off by default; each applies to the Local Host transport after a restart.
  const handleHttpProxySocks5Change = useCallback(
    async (socks5: string) => {
      const normalized = socks5.trim();
      await runSettingsActionAsync({ operation: () => updateLocalSettings({ httpProxySocks5: normalized }), surface: "field" });
      setHttpProxySocks5(normalized);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleHttpProxyPacUrlChange = useCallback(
    async (pacUrl: string) => {
      const normalized = pacUrl.trim();
      await runSettingsActionAsync({ operation: () => updateLocalSettings({ httpProxyPacUrl: normalized }), surface: "field" });
      setHttpProxyPacUrl(normalized);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleHttpProxyFollowSystemChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({ operation: () => updateLocalSettings({ httpProxyFollowSystem: enabled }) });
      if (!saved.ok) return;
      setHttpProxyFollowSystem(enabled);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleHttpProxyWpadChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({ operation: () => updateLocalSettings({ httpProxyWpad: enabled }) });
      if (!saved.ok) return;
      setHttpProxyWpad(enabled);
      toast(intl.formatMessage({ id: "settings.httpProxySavedHint" }));
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleDataBaseDirChange = useCallback(
    async (dir: string) => {
      await runSettingsActionAsync({
        operation: () => updateDataBaseDir(dir),
        surface: "toastAndField",
      });
    },
    [updateDataBaseDir, runSettingsActionAsync],
  );
  const handleTaskAutoArchiveEnabledChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateLocalSettings({ taskAutoArchiveEnabled: enabled }),
      });
      if (!saved.ok) return;
      setTaskAutoArchiveEnabled(enabled);
    },
    [updateLocalSettings, runSettingsActionAsync],
  );
  const handleTaskAutoArchiveOlderThanDaysChange = useCallback(
    async (days: number) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateLocalSettings({ taskAutoArchiveOlderThanDays: days }),
      });
      if (!saved.ok) return;
      setTaskAutoArchiveOlderThanDays(days);
    },
    [updateLocalSettings, runSettingsActionAsync],
  );
  // keep-awake: go to useSettings Unified writing + syncAppSettings, and Automations/Create page entrance to share the same state source.
  const handleKeepAwakeWhileRunningChange = useCallback(
    async (enabled: boolean) => {
      await runSettingsActionAsync({
        operation: () => updateSharedSettings({ keepAwakeWhileRunning: enabled }),
      });
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleDesktopChromiumHardwareAccelerationChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({ desktopChromiumHardwareAccelerationEnabled: enabled }),
      });
      if (!saved.ok) return;
      // Help ▸ Troubleshooting labels its GPU item from this setting (specs/native-desktop-edges.md).
      platform.syncAppSettings?.({ desktopChromiumHardwareAccelerationEnabled: enabled });
      setDesktopChromiumHardwareAccelerationEnabled(enabled);
      toast(
        intl.formatMessage({
          id: "settings.desktopChromiumHardwareAccelerationSavedHint",
        }),
      );
    },
    [updateLocalSettings, intl, platform, runSettingsActionAsync],
  );
  const handleEmbeddedBrowserAllowInsecureCertificatesChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () =>
          updateLocalSettings({ embeddedBrowserAllowInsecureCertificates: enabled }),
      });
      if (!saved.ok) return;
      setEmbeddedBrowserAllowInsecureCertificates(enabled);
      // Certificate Strategy main Start the fashion Session The change must be re-started before it is changed verifyProc.
      toast(
        intl.formatMessage({
          id: "settings.embeddedBrowserAllowInsecureCertificatesSavedHint",
        }),
      );
    },
    [updateLocalSettings, intl, runSettingsActionAsync],
  );
  const handleMessageStreamShowTodosChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateSharedSettings({ messageStreamShowTodos: enabled }),
      });
      if (!saved.ok) return;
      setMessageStreamShowTodos(enabled);
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleToolGroupingExploreEnabledChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateSharedSettings({ toolGroupingExploreEnabled: enabled }),
      });
      if (!saved.ok) return;
      setToolGroupingExploreEnabled(enabled);
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleToolGroupingTerminalEnabledChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateSharedSettings({ toolGroupingTerminalEnabled: enabled }),
      });
      if (!saved.ok) return;
      setToolGroupingTerminalEnabled(enabled);
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleToolGroupingChangesEnabledChange = useCallback(
    async (enabled: boolean) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateSharedSettings({ toolGroupingChangesEnabled: enabled }),
      });
      if (!saved.ok) return;
      setToolGroupingChangesEnabled(enabled);
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleOrvletInteractionBehaviorChange = useCallback(
    async (behavior: OrvletInteractionBehavior) => {
      const saved = await runSettingsActionAsync({
        operation: () => updateSharedSettings({ orvletInteractionBehavior: behavior }),
      });
      if (!saved.ok) return;
      setOrvletInteractionBehavior(behavior);
    },
    [updateSharedSettings, runSettingsActionAsync],
  );
  const handleFooterThemeChange = useCallback(
    (value: string) => {
      if (
        value === "light" ||
        value === "dim" ||
        value === "dark" ||
        value === "orvlet-light" ||
        value === "orvlet-dim" ||
        value === "orvlet-dark" ||
        value === "system"
      ) {
        (() => setTheme(value as Theme))();
      }
    },
    [setTheme],
  );
  const handleCodePreviewSettingsChange = useCallback(
    (patch: Parameters<typeof setCodePreviewSettings>[0]) => {
      return setCodePreviewSettings(patch);
    },
    [setCodePreviewSettings],
  );
  const activeSectionMeta = settingsSections.find((section) => section.id === activeSection);
  const settingsPageIndex = useSettingsPageIndex(
    settingsSectionContentRef,
    settingsMainRef,
    activeSection,
  );
  // Row P6-1: a deep link to a section stacked on a page scrolls to that section's heading.
  useEffect(() => {
    if (settingsViewOpen) return;
    const target = resolveSettingsDeepLink(activeSection, "new");
    if (target.kind !== "page" || NEW_PAGE_ENTRY_SECTIONS[target.page] === activeSection) return;
    const frame = requestAnimationFrame(() => {
      settingsSectionContentRef.current
        ?.querySelector<HTMLElement>(`[data-settings-page-section="${activeSection}"]`)
        ?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSection, settingsViewOpen]);
  // Row 2945: in the new layout the Usage section lives on the status-bar usage chip; open it there and leave Settings.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    if (!onBackRef.current || !redirectsToUsageChip(activeSection, "new")) return;
    writeLastSettingsSectionPreference("general");
    requestOpenUsageChip();
    onBackRef.current();
  }, [activeSection]);
  // Row 2942: Settings > Terminal lives in the terminal panel header menu; open it there and leave Settings.
  useEffect(() => {
    if (!onBackRef.current || !redirectsToTerminalMenu(activeSection, "new")) return;
    writeLastSettingsSectionPreference("general");
    requestOpenTerminalSettings();
    onBackRef.current();
  }, [activeSection]);
  // The visible section list can change after the platform check resolves (desktop-only sections).
  // If the active section is no longer visible, fall back to the first visible one instead of rendering nothing.
  useEffect(() => {
    setActiveSection((current) => resolveSettingsSectionForPlatform(current, settingsSections));
  }, [settingsSections]);
  if (!activeSectionMeta) {
    return null;
  }

  // Row P6-1: in the new layout Settings is six pages. A page stacks the existing section components whose home it is;
  // sections that live on a surface keep opening here as a single section (with a note), never a dead end.
  const deepLinkTarget = resolveSettingsDeepLink(activeSection, "new");
  // The Capabilities and Models sheets (rows P3-1, P2-1) keep their own tab lists instead of the six pages.
  const capabilityTabs = (isCapabilitySection(activeSection) || isModelSection(activeSection));
  const newPage: NewSettingsPage | null =
    deepLinkTarget.kind === "page" ? deepLinkTarget.page : null;
  const pagesMode = newPage !== null && !capabilityTabs;
  // The optional-engine warning is shown once per visit to the Models page group (specs/clean-pro-ui.md).
  const inModelsGroup = capabilityTabs && isModelSection(activeSection);
  // Every page and the All settings index open at the top, under their own title, not at the previous scroll offset.
  useEffect(() => {
    settingsMainRef.current?.scrollTo({ top: 0 });
  }, [settingsIndexOpen, settingsEssentialsOpen, activeSection, newPage]);
  const visiblePageSections = newPage
    ? sectionsForNewPage(newPage).filter((id) => settingsSections.some((section) => section.id === id))
    : [];
  // Row P3-2: the Agents tab of the Capabilities sheet stacks the agent pages the platform offers.
  const agentSections =
    capabilityTabs && isAgentSection(activeSection)
      ? AGENT_SECTION_IDS.filter((id) => settingsSections.some((section) => section.id === id))
      : [];
  const movedNote =
    deepLinkTarget.kind === "surface" && !capabilityTabs ? deepLinkTarget.note : null;

  const activeSectionLabel = intl.formatMessage({
    id: activeSectionMeta.contentTitleId ?? activeSectionMeta.titleId,
  });
  const settingsBreadcrumbSectionLabel =
    activeSection === "plugin" && pluginNavigationOrigin === "plugin-store"
      ? intl.formatMessage({ id: "workspace.openPluginsSettings" })
      : activeSectionLabel;
  const visibleSettingsBreadcrumbItems =
    !pagesMode && settingsBreadcrumbItems[0]?.label === settingsBreadcrumbSectionLabel
      ? settingsBreadcrumbItems
      : [];
  const hasVisibleSettingsBreadcrumb = visibleSettingsBreadcrumbItems.length >= 2;
  const showActiveSectionTitle =
    !hasVisibleSettingsBreadcrumb ||
    (activeSection === "plugin" && pluginNavigationOrigin === "plugin-store");

  const newPageLabel = newPage ? intl.formatMessage({ id: NEW_PAGE_LABEL_IDS[newPage] }) : activeSectionLabel;
  const renderSectionBody = (sectionId: SettingsSectionId) => (
    <>
      {sectionId === "general" ? (
                          <GeneralSectionContent
                            interfaceMode={interfaceMode}
                            setInterfaceMode={setInterfaceMode}
                            isDesktop={isDesktop}
                            notificationEnabled={notificationEnabled}
                            notificationSoundEnabled={notificationSoundEnabled}
                            keepAwakeWhileRunning={sharedSettings?.keepAwakeWhileRunning ?? false}
                            desktopChromiumHardwareAccelerationEnabled={
                              desktopChromiumHardwareAccelerationEnabled
                            }
                            setNotificationEnabled={setNotificationEnabled}
                            setNotificationSoundEnabled={setNotificationSoundEnabled}
                            taskAutoArchiveEnabled={taskAutoArchiveEnabled}
                            taskAutoArchiveOlderThanDays={taskAutoArchiveOlderThanDays}
                            orvletInteractionBehavior={orvletInteractionBehavior}
                            askUserQuestionAutoResolutionEnabled={
                              askUserQuestionAutoResolutionEnabled
                            }
                            onTaskAutoArchiveEnabledChange={handleTaskAutoArchiveEnabledChange}
                            onTaskAutoArchiveOlderThanDaysChange={
                              handleTaskAutoArchiveOlderThanDaysChange
                            }
                            onKeepAwakeWhileRunningChange={handleKeepAwakeWhileRunningChange}
                            onDesktopChromiumHardwareAccelerationChange={
                              handleDesktopChromiumHardwareAccelerationChange
                            }
                            onOrvletInteractionBehaviorChange={
                              handleOrvletInteractionBehaviorChange
                            }
                            onAskUserQuestionAutoResolutionEnabledChange={
                              handleAskUserQuestionAutoResolutionEnabledChange
                            }
                          />
                        ) : sectionId === "personalization" ? (
                          <PersonalizationSection />
                        ) : sectionId === "webSearch" ? (
                          <WebSearchSection />
                        ) : sectionId === "git" ? (
                          <>
                            <GitSettingsSection
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                            />
                            <SecurityHookCard
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                            />
                          </>
                        ) : sectionId === "appearance" ? (
                          <AppearanceSectionContent
                            codePreviewSettings={codePreviewSettings}
                            setCodePreviewSettings={handleCodePreviewSettingsChange}
                            theme={theme}
                            setTheme={(nextTheme) => handleFooterThemeChange(nextTheme)}
                            preferDimForSystemDark={preferDimForSystemDark}
                            setPreferDimForSystemDark={setPreferDimForSystemDark}
                            uiFontSizePx={uiFontSizePx}
                            setUiFontSizePx={(fontSizePx) => (() => setUiFontSizePx(fontSizePx))()}
                            pluginThemeWorkspace={
                              activeWorkspacePath && !activeWorkspaceIdentity?.startsWith("remote:")
                                ? { workspacePath: activeWorkspacePath, ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}) }
                                : null
                            }
                          >
                            <ConversationSettingsGroup
                              messageStreamShowTodos={messageStreamShowTodos}
                              toolGroupingExploreEnabled={toolGroupingExploreEnabled}
                              toolGroupingTerminalEnabled={toolGroupingTerminalEnabled}
                              toolGroupingChangesEnabled={toolGroupingChangesEnabled}
                              onMessageStreamShowTodosChange={handleMessageStreamShowTodosChange}
                              onToolGroupingExploreEnabledChange={
                                handleToolGroupingExploreEnabledChange
                              }
                              onToolGroupingTerminalEnabledChange={
                                handleToolGroupingTerminalEnabledChange
                              }
                              onToolGroupingChangesEnabledChange={
                                handleToolGroupingChangesEnabledChange
                              }
                            />
                          </AppearanceSectionContent>
                        ) : sectionId === "terminal" ? (
                          <TerminalSectionContent
                            terminalInheritSystemProfile={terminalInheritSystemProfile}
                            terminalFontFamily={terminalFontFamily}
                            terminalPredictiveEcho={terminalPredictiveEcho}
                            nativeSearchEnhancementsEnabled={nativeSearchEnhancementsEnabled}
                            onTerminalInheritSystemProfileChange={
                              handleTerminalInheritSystemProfileChange
                            }
                            onTerminalFontFamilyChange={handleTerminalFontFamilyChange}
                            onTerminalPredictiveEchoChange={handleTerminalPredictiveEchoChange}
                            onNativeSearchEnhancementsEnabledChange={
                              handleNativeSearchEnhancementsEnabledChange
                            }
                            backgroundTerminals={
                              <ServiceProvider services={localHostServices}>
                                <TerminalRuntimeSettingsGroup />
                                <BackgroundTerminalsGroup />
                                <TerminalReplaySettingsGroup />
                                <TerminalWorkbenchSettingsGroup />
                                <TerminalShellProfilesSettings />
                              </ServiceProvider>
                            }
                          />
                        ) : sectionId === "workspaceDependencies" ? (
                          <WorkspaceDependenciesSection
                            service={workspaceDependenciesManagedRuntimeService}
                          />
                        ) : sectionId === "privacy" ? (
                          <ServiceProvider services={localHostServices}>
                            {/* Provider settings are local global facts; never read them from a remote host. */}
                            <PrivacyNetworkSection
                              httpProxy={httpProxy}
                              httpProxyNoProxy={httpProxyNoProxy}
                              httpProxyCaCertPath={httpProxyCaCertPath}
                              huggingFaceMirror={huggingFaceMirror}
                              onHuggingFaceMirrorChange={handleHuggingFaceMirrorChange}
                              httpProxySocks5={httpProxySocks5}
                              httpProxyPacUrl={httpProxyPacUrl}
                              httpProxyFollowSystem={httpProxyFollowSystem}
                              httpProxyWpad={httpProxyWpad}
                              onHttpProxySocks5Change={handleHttpProxySocks5Change}
                              onHttpProxyPacUrlChange={handleHttpProxyPacUrlChange}
                              onHttpProxyFollowSystemChange={handleHttpProxyFollowSystemChange}
                              onHttpProxyWpadChange={handleHttpProxyWpadChange}
                              modelIoFullRetentionEnabled={modelIoFullRetentionEnabled}
                              onHttpProxyChange={handleHttpProxyChange}
                              onHttpProxyNoProxyChange={handleHttpProxyNoProxyChange}
                              onHttpProxyCaCertPathChange={handleHttpProxyCaCertPathChange}
                              onModelIoFullRetentionEnabledChange={
                                handleModelIoFullRetentionEnabledChange
                              }
                            />
                            <WorkspaceLookasideSettingsGroup key={activeWorkspaceIdentity?.trim() || activeWorkspacePath || "none"}
                              workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity}
                              remote={Boolean(activeWorkspaceTab?.remoteSessionId || activeWorkspaceTab?.remoteTarget || activeWorkspaceIdentity?.startsWith("remote:"))} />
                            <SourceControlAccountsSection />
                          </ServiceProvider>
                        ) : sectionId === "dataStorage" ? (
                          <ServiceProvider services={localHostServices}>
                          <DataStorageSection
                            dataBaseDir={dataBaseDir}
                            defaultHomeDir={defaultHomeDir}
                            hostPlatform={hostPlatform}
                            isDesktop={isDesktop}
                            platform={platform}
                            onDataBaseDirChange={handleDataBaseDirChange}
                            onSelectDataBaseDir={selectDirectory}
                            onOpenOnboardingDialog={openExternalAgentImport}
                          />
                          </ServiceProvider>
                        ) : sectionId === "diagnostics" ? (
                          <ServiceProvider services={localHostServices}>
                          <DiagnosticsSection
                            dataBaseDir={dataBaseDir}
                            defaultHomeDir={defaultHomeDir}
                            hostPlatform={hostPlatform}
                            platform={platform}
                            {...(activeWorkspacePath ? { workspacePath: activeWorkspacePath } : {})}
                            {...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {})}
                          />
                          </ServiceProvider>
                        ) : sectionId === "localModels" ? (
                          <LocalModelsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onReturnToChat={onBack}
                            onOpenModelView={(view) =>
                              setActiveSettingsSection(
                                view === "library" ? "modelLibrary" : view === "providers" ? "modelProvider" : "modelEngine",
                              )
                            }
                            isNativeMacShell={Boolean(isMacDesktop && !isDesktop)}
                          />
                        ) : sectionId === "modelLibrary" ? (
                          <ModelLibrarySection
                            group="library"
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onReturnToChat={onBack}
                            isNativeMacShell={Boolean(isMacDesktop && !isDesktop)}
                          />
                        ) : sectionId === "modelEngine" ? (
                          <ModelLibrarySection
                            group="engine"
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onReturnToChat={onBack}
                            isNativeMacShell={Boolean(isMacDesktop && !isDesktop)}
                          />
                        ) : sectionId === "autoTune" ? (
                          <ServiceProvider services={localHostServices}>
                            <AutoTuneLabSection />
                          </ServiceProvider>
                        ) : sectionId === "modelMedia" ? (
                          <ModelLibrarySection
                            group="media"
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onReturnToChat={onBack}
                            isNativeMacShell={Boolean(isMacDesktop && !isDesktop)}
                          />
                        ) : sectionId === "modelLab" ? (
                          <ModelLibrarySection
                            group="lab"
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onReturnToChat={onBack}
                            isNativeMacShell={Boolean(isMacDesktop && !isDesktop)}
                          />
                        ) : sectionId === "weightSpace" ? (
                          <WeightSpaceSection
                            workspacePath={activeWorkspacePath ?? undefined}
                            workspaceIdentity={activeWorkspaceIdentity ?? undefined}
                            isRemoteWorkspace={Boolean(
                              activeWorkspaceTab?.remoteSessionId?.trim() ||
                              activeWorkspaceTab?.remoteTarget,
                            )}
                          />
                        ) : sectionId === "engineApi" ? (
                          <ServiceProvider services={localHostServices}>
                            <EngineApiSection />
                          </ServiceProvider>
                        ) : sectionId === "computerUse" ? (
                          <ServiceProvider services={localHostServices}>
                            <ComputerUseSection
                              isRemoteWorkspace={Boolean(
                                activeWorkspaceTab?.remoteSessionId?.trim() ||
                                activeWorkspaceTab?.remoteTarget,
                              )}
                            />
                          </ServiceProvider>
                        ) : sectionId === "voice" ? (
                          <ServiceProvider services={localHostServices}>
                            <VoiceSection />
                          </ServiceProvider>
                        ) : sectionId === "remoteControl" ? (
                          <RemoteControlSection />
                        ) : sectionId === "messagingChannels" ? (
                          <MessagingChannelsSection />
                        ) : sectionId === "dot" ? (
                          <DotSection {...(onCreateTask ? { onCreateTask } : {})} />
                        ) : sectionId === "sidecars" ? (
                          <SidecarsSection />
                        ) : sectionId === "connectors" ? (
                          <ServiceProvider services={localHostServices}>
                            <ConnectorsSection
                              isRemoteWorkspace={Boolean(
                                activeWorkspaceTab?.remoteSessionId?.trim() ||
                                activeWorkspaceTab?.remoteTarget,
                              )}
                              project={
                                activeWorkspaceTab
                                  ? activeWorkspaceTab.workspaceIdentity?.trim() || activeWorkspaceTab.workspacePath
                                  : null
                              }
                            />
                          </ServiceProvider>
                        ) : sectionId === "shortcuts" ? (
                          <ShortcutSettingsSection isDesktop={Boolean(isDesktop)} />
                        ) : sectionId === "modelProvider" ? (
                          <ServiceProvider services={localHostServices}>
                            {/* The model configuration belongs to the local global facts source; activate the remote workspace It cannot be injected in the distance Host. */}
                            <ModelProviderSection
                              workspacePath={activeWorkspacePath ?? captionWorkspacePath ?? ""}
                              connectivityWorkspacePath={
                                localModelProviderConnectivityWorkspacePath
                              }
                              connectivityWorkspaceRequired={isRemoteModelProviderWorkspace}
                              pendingModelProviderTarget={pendingModelProviderTarget}
                              onConsumePendingModelProviderTarget={() =>
                                setPendingModelProviderTarget(undefined)
                              }
                              folderModelsWorkspace={{
                                workspacePath: activeWorkspacePath,
                                ...(activeWorkspaceIdentity
                                  ? { workspaceIdentity: activeWorkspaceIdentity }
                                  : {}),
                                isProject:
                                  Boolean(activeWorkspacePath) &&
                                  activeWorkspaceTab?.workspacePurpose !== "conversation",
                                ...(activeWorkspaceTab?.label ? { label: activeWorkspaceTab.label } : {}),
                              }}
                            />
                          </ServiceProvider>
                        ) : sectionId === "memory" ? (
                          <ServiceProvider services={localHostServices}>
                            {/* Memory catalog Always use local Host, Avoid the distance workspace Wrong reading of the data. */}
                            <MemorySettingsSection
                              memoryEnabled={memoryEnabled}
                              memoryService={localHostServices.memoryService}
                              onMemoryEnabledChange={handleMemoryEnabledChange}
                              projectMemoryViewerAvailable={Boolean(isDesktop)}
                              workspaceDisplayNames={memoryWorkspaceDisplayNames}
                              reorganizeProject={
                                activeWorkspacePath && !isRemoteModelProviderWorkspace && activeWorkspaceTab?.workspacePurpose !== "conversation"
                                  ? { workspacePath: activeWorkspacePath, label: activeWorkspaceTab?.label?.trim() || getPathLeaf(activeWorkspacePath) }
                                  : null
                              }
                              graphMemoryService={localHostServices.graphMemoryService ?? null}
                              graphProject={
                                activeWorkspacePath && !isRemoteModelProviderWorkspace && activeWorkspaceTab?.workspacePurpose !== "conversation"
                                  ? {
                                      workspacePath: activeWorkspacePath,
                                      ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
                                      label: activeWorkspaceTab?.label?.trim() || getPathLeaf(activeWorkspacePath),
                                    }
                                  : null
                              }
                            />
                          </ServiceProvider>
                        ) : sectionId === "plugin" ? (
                          <PluginsSection
                            key={`plugin:${settingsSectionNavigationVersion}`}
                            isDesktop={Boolean(isDesktop)}
                            isMacDesktop={Boolean(isMacDesktop)}
                            initialTab={pluginTab}
                            initialScopeKey={pluginScopeKey}
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            showMarketplaceBreadcrumb={pluginNavigationOrigin === "plugin-store"}
                            onCreateTask={onCreateTask}
                            onOpenPluginStore={(_returnScopeKey, intent) => {
                              // Adding markets and browsing plugins first leave the setup and then show the store.
                              requestPluginStoreOpen({ returnScopeKey: "user", intent });
                              onBack?.();
                            }}
                          />
                        ) : sectionId === "mcpApps" ? (
                          <McpAppsSection
                            key={`mcpApps:${settingsSectionNavigationVersion}`}
                            {...(activeWorkspacePath ? { workspacePath: activeWorkspacePath } : {})}
                            {...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {})}
                          />
                        ) : sectionId === "mcp" ? (
                          <PluginsSection
                            key={`mcp:${settingsSectionNavigationVersion}`}
                            mode="mcp"
                            initialScopeKey={pluginScopeKey}
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onCreateTask={onCreateTask}
                            onOpenPluginStore={(_returnScopeKey, intent) => {
                              // Adding markets and browsing plugins first leave the setup and then show the store.
                              requestPluginStoreOpen({ returnScopeKey: "user", intent });
                              onBack?.();
                            }}
                          />
                        ) : sectionId === "skill" ? (
                          <PluginsSection
                            key={`skill:${settingsSectionNavigationVersion}`}
                            mode="skill"
                            // The curator sits under the scope and search bar, like the toolbar of every other list page.
                            belowToolbar={
                              <ServiceProvider services={localHostServices}>
                                <SkillCuratorCard
                                  workspacePath={activeWorkspacePath}
                                  workspaceIdentity={activeWorkspaceIdentity}
                                />
                              </ServiceProvider>
                            }
                            initialScopeKey={pluginScopeKey}
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onCreateTask={onCreateTask}
                            onOpenPluginStore={(_returnScopeKey, intent) => {
                              // Adding markets and browsing plugins first leave the setup and then show the store.
                              requestPluginStoreOpen({ returnScopeKey: "user", intent });
                              onBack?.();
                            }}
                          />
                        ) : sectionId === "migration" ? (
                          <MigrationSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            isDesktop={Boolean(isDesktop || isMacDesktop)}
                            onOpenAgentImport={() => setActiveSettingsSection("dataStorage")}
                          />
                        ) : sectionId === "usage" ? (
                          <UsageStatsSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} onSetPrice={() => setActiveSettingsSection("modelProvider")} />
                        ) : sectionId === "codingAgents" ? (
                          <CodingAgentsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            {...(onBack ? { onLeaveSettings: onBack } : {})}
                          />
                        ) : sectionId === "agentBehavior" ? (
                          <ServiceProvider services={localHostServices}>
                            {/* The customization files belong to this Mac's Host (specs/prompt-templates.md). */}
                            <AgentBehaviorSection
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                            />
                          </ServiceProvider>
                        ) : sectionId === "subagents" ? (
                          <SubagentsSection
                            onManageModels={handleOpenModelProviderSettings}
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                          />
                        ) : sectionId === "automations" ? (
                          // The automation list lives in the Automations view; Settings holds the
                          // polling and attempt settings (specs/automation-triggers.md).
                          <AutomationTriggerSettings onOpenAutomations={onBack} />
                        ) : sectionId === "commands" ? (
                          <PluginsSection
                            mode="command"
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            onCreateTask={onCreateTask}
                            onOpenPluginStore={(_returnScopeKey, intent) => {
                              // Adding markets and browsing plugins first leave the setup and then show the store.
                              requestPluginStoreOpen({ returnScopeKey: "user", intent });
                              onBack?.();
                            }}
                          />
                        ) : sectionId === "hooks" ? (
                          <>
                            <FolderTrustSettingsCard
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                            />
                            <HooksSection
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                            />
                          </>
                        ) : sectionId === "extensions" ? (
                          <ExtensionsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                          />
                        ) : sectionId === "instructionsRules" ? (
                          <InstructionsRulesSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            workspaceLabel={activeWorkspaceTab?.label}
                          />
                        ) : sectionId === "projectFolders" ? (
                          <ProjectFoldersSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            workspaceLabel={activeWorkspaceTab?.label}
                          />
                        ) : sectionId === "filesFolder" ? (
                          <FilesFolderSection />
                        ) : sectionId === "whatsNew" ? (
                          <div className="min-w-0 space-y-8">
                            <WhatsNewSection />
                            <CommandLineSection />
                          </div>
                        ) : sectionId === "secrets" ? (
                          <ServiceProvider services={localHostServices}>
                            <SecretsSection />
                          </ServiceProvider>
                        ) : sectionId === "environments" ? (
                          <EnvironmentsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                          />
                        ) : sectionId === "knowledge" ? (
                          <KnowledgeSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                          />
                        ) : sectionId === "codeMap" ? (
                          <CodeMapSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                          />
                        ) : sectionId === "learnedShortcuts" ? (
                          <LearnedShortcutsSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} />
                        ) : sectionId === "appCli" ? (
                          <AppCliSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} />
                        ) : sectionId === "insights" ? (
                          <InsightsSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} workspaceTabs={workspaceTabs} />
                        ) : sectionId === "advanced" ? (
                          <AdvancedSection />
                        ) : sectionId === "shareSetup" ? (
                          <SetupShareSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} />
                        ) : sectionId === "repoWiki" ? (
                          <ConnectedWikiSurface
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                          />
                        ) : sectionId === "evaluations" ? (
                          <EvaluationsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                          />
                        ) : sectionId === "media" ? (
                          <MediaSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            remoteSessionId={activeWorkspaceTab?.remoteSessionId}
                          />
                        ) : sectionId === "modelComparisons" ? (
                          <ModelComparisonsSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            onOpenModels={() => setActiveSettingsSection("modelProvider")}
                          />
                        ) : sectionId === "decisionPlayground" ? (
                          <DecisionPlaygroundSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                          />
                        ) : sectionId === "experimental" ? (
                          <ExperimentalSection />
                        ) : sectionId === "auditLog" ? (
                          <AuditLogSection workspaceTabs={workspaceTabs} />
                        ) : sectionId === "commandSandbox" ? (
                          <>
                            <CommandSandboxSection
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                              workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                              workspaceLabel={activeWorkspaceTab?.label}
                            />
                            <AutoFormatSettingsCard
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                              workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            />
                            <GitCheckpointSettingsCard
                              workspacePath={activeWorkspacePath}
                              workspaceIdentity={activeWorkspaceIdentity}
                              workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            />
                          </>
                        ) : sectionId === "workspaceFileSearch" ? (
                          <WorkspaceFileSearchSection
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            workspacePurpose={activeWorkspaceTab?.workspacePurpose}
                            workspaceLabel={activeWorkspaceTab?.label}
                          />
                        ) : sectionId === "browser" ? (
                          <BrowserSettingsSection
                            isDesktop={Boolean(isDesktop)}
                            isMacDesktop={Boolean(isMacDesktop)}
                            workspacePath={activeWorkspacePath}
                            workspaceIdentity={activeWorkspaceIdentity}
                            embeddedBrowserAllowInsecureCertificates={
                              embeddedBrowserAllowInsecureCertificates
                            }
                            onEmbeddedBrowserAllowInsecureCertificatesChange={
                              handleEmbeddedBrowserAllowInsecureCertificatesChange
                            }
                          />
                        ) : null}
    </>
  );

  const settingsBody = (
    <div
      data-testid={TID_SETTINGS_PAGE}
      data-active-section={activeSection}
      data-settings-embedded={embedded ? "true" : undefined}
      className="relative flex h-full min-h-0 min-w-0 w-full flex-col overflow-clip bg-background"
    >
      <SettingsBreadcrumbProvider
        onItemsChange={setSettingsBreadcrumbItems}
        sectionLabel={settingsBreadcrumbSectionLabel}
      >
        <WindowBar
          showLeadingDivider={Boolean(onBack)}
          className={!embedded && isMacDesktop ? "pl-20" : undefined}
          leading={
            onBack ? (
              <ControlHintTooltip
                title={intl.formatMessage({ id: "workspace.backToWorkspace" })}
                side="bottom"
                align="start"
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={TID_SETTINGS_BACK_BUTTON}
                  aria-label={intl.formatMessage({ id: "workspace.backToWorkspace" })}
                  className="gap-1.5 text-ui-sm text-foreground-subtle hover:text-foreground [app-region:no-drag]"
                  onClick={() => {
                    if (pluginNavigationOrigin === "plugin-store") {
                      requestPluginStoreOpen("user");
                    }
                    onBack?.();
                    restoreFocusAfterSettings(focusBeforeSettings);
                  }}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                  <span>{intl.formatMessage({ id: "workspace.backToWorkspace" })}</span>
                </Button>
              </ControlHintTooltip>
            ) : null
          }
          title={
            hasVisibleSettingsBreadcrumb ? (
              <SettingsHeaderBreadcrumb
                ariaLabel={intl.formatMessage({ id: "settings.breadcrumbLabel" })}
                items={visibleSettingsBreadcrumbItems}
              />
            ) : (
              <span className="truncate font-medium text-foreground">
                {capabilityTabs && isModelSection(activeSection)
                  ? "Models"
                  : capabilityTabs
                    ? "Plugin marketplace"
                    : intl.formatMessage({ id: "settings.title" })}
              </span>
            )
          }
          actions={
            <WorkspaceHelpMenuButton
              className="relative z-50 [app-region:no-drag]"
              isDesktop={Boolean(isDesktop)}
              showLabel
            />
          }
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          {/* Below 1024px (e.g. 960px Split View), collapse the sub-navigation rail into a compact top selector so content gets full width (DESIGN.md). */}
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-panel px-4 py-2 lg:hidden">
            <span className="shrink-0 text-ui-sm font-medium text-foreground-subtle">
              {capabilityTabs && isModelSection(activeSection) ? "Models section" : "Settings"}
            </span>
            {pagesMode || !capabilityTabs ? (
              <Select
                value={settingsIndexOpen ? "__index__" : settingsEssentialsOpen ? "__essentials__" : (newPage ?? NEW_SETTINGS_PAGES[0])}
                onValueChange={(value) => {
                  if (value === "__index__") {
                    setSettingsIndexOpen(true);
                    return;
                  }
                  if (value === "__essentials__") {
                    openSettingsEssentials();
                    return;
                  }
                  const targetPage = NEW_SETTINGS_PAGES.find((page) => page === value);
                  if (!targetPage) return;
                  setPluginNavigationOrigin(undefined);
                  setSettingsSectionNavigationVersion((version) => version + 1);
                  setActiveSettingsSection(NEW_PAGE_ENTRY_SECTIONS[targetPage]);
                }}
              >
                <SelectTrigger
                  variant="outline"
                  size="default"
                  className="min-w-48 max-w-full"
                  aria-label={intl.formatMessage({ id: "settings.navLabel" })}
                  data-testid="settings-narrow-section-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__essentials__">{intl.formatMessage({ id: "settingsTrust.essentials.nav" })}</SelectItem>
                  {NEW_SETTINGS_PAGES.map((page) => (
                    <SelectItem key={page} value={page}>
                      {intl.formatMessage({ id: NEW_PAGE_LABEL_IDS[page] })}
                    </SelectItem>
                  ))}
                  <SelectItem value="__index__">All settings</SelectItem>
                </SelectContent>
              </Select>
            ) : (
              <Select
                value={activeSection}
                onValueChange={(value) => {
                  const target = settingsSections.find((section) => section.id === value);
                  if (!target) return;
                  setPluginNavigationOrigin(undefined);
                  setSettingsSectionNavigationVersion((version) => version + 1);
                  setActiveSettingsSection(target.id);
                }}
              >
                <SelectTrigger
                  variant="outline"
                  size="default"
                  className="min-w-48 max-w-full"
                  aria-label={
                    isModelSection(activeSection)
                      ? "Models section"
                      : intl.formatMessage({ id: "settings.navLabel" })
                  }
                  data-testid="settings-narrow-section-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {settingsSectionGroups.map((group, groupIndex) => (
                    <Fragment key={group.id}>
                      {groupIndex > 0 ? <SelectSeparator /> : null}
                      <SelectGroup>
                        <SelectLabel className="py-1 text-ui-xs font-medium text-foreground-subtle">{intl.formatMessage({ id: group.titleId })}</SelectLabel>
                        {group.sections.map(({ id, titleId }) => (
                          <SelectItem key={id} value={id}>
                            {intl.formatMessage({ id: titleId })}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </Fragment>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          {/* Settings navigation lives in the content column; the app sidebar stays on the left. */}
          <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-panel lg:flex">
              <nav
                ref={settingsNavRef}
                data-focus-area="settings-list"
                aria-label={intl.formatMessage({ id: "settings.navLabel" })}
                // While rows are scrolled out of view a divider and a short fade mark the edge
                // under the header and above the footer, so no row looks cut in half.
                className={cn(
                  "min-h-0 flex-1 overflow-y-auto px-2.5 py-3",
                                    settingsNavEdges.top && settingsNavEdges.bottom
                    ? "[mask-image:linear-gradient(to_bottom,transparent,black_2.5rem,black_calc(100%-2.5rem),transparent)]"
                    : settingsNavEdges.top
                      ? "[mask-image:linear-gradient(to_bottom,transparent,black_2.5rem)]"
                      : settingsNavEdges.bottom
                        ? "[mask-image:linear-gradient(to_bottom,black_calc(100%-2.5rem),transparent)]"
                        : undefined,
                )}
              >
                <div className="space-y-3">
                  {pagesMode || !capabilityTabs ? (
                    <div role="group" aria-label={intl.formatMessage({ id: "settings.navLabel" })} className="space-y-1.5">
                      <SettingsSidebarButton
                        icon={Star}
                        label={intl.formatMessage({ id: "settingsTrust.essentials.nav" })}
                        active={settingsEssentialsOpen}
                        aria-current={settingsEssentialsOpen ? "page" : undefined}
                        data-testid="settings-essentials-open"
                        onClick={openSettingsEssentials}
                      >
                        <span className="truncate text-ui-base">{intl.formatMessage({ id: "settingsTrust.essentials.nav" })}</span>
                      </SettingsSidebarButton>
                      {NEW_SETTINGS_PAGES.map((page) => {
                        const label = intl.formatMessage({ id: NEW_PAGE_LABEL_IDS[page] });
                        const isActive = newPage === page && pagesMode && !settingsViewOpen;
                        return (
                          <Fragment key={page}>
                          <SettingsSidebarButton
                            icon={NEW_PAGE_ICONS[page]}
                            label={label}
                            active={isActive}
                            aria-current={isActive ? "page" : undefined}
                            data-testid={testId(TID_SETTINGS_SECTION_NAV, page)}
                            onClick={() => {
                              setPluginNavigationOrigin(undefined);
                              setSettingsSectionNavigationVersion((version) => version + 1);
                              setActiveSettingsSection(NEW_PAGE_ENTRY_SECTIONS[page]);
                            }}
                          >
                            <span className="truncate text-ui-base">{label}</span>
                          </SettingsSidebarButton>
                          {isActive && !settingsViewOpen && page !== "advanced" && page !== "appearance" ? (
                        <SettingsPageAnchors
                          entries={settingsPageIndex.entries}
                          activeKey={settingsPageIndex.activeKey}
                          onJump={settingsPageIndex.jumpTo}
                        />
                          ) : null}
                          </Fragment>
                        );
                      })}
                      {/* Direct jump to Models & providers plus the A–Z index (specs/feature-discoverability.md). */}
                      <div className="mt-1.5 space-y-1 border-t border-border pt-1.5">
                        <SettingsSidebarButton
                          icon={Cpu}
                          label="Models & providers"
                          active={false}
                          data-testid="settings-open-model-providers"
                          onClick={() => {
                            setPluginNavigationOrigin(undefined);
                            setSettingsIndexOpen(false);
                            setSettingsSectionNavigationVersion((version) => version + 1);
                            setActiveSettingsSection("modelProvider");
                          }}
                        >
                          <span className="truncate text-ui-base">Models &amp; providers</span>
                        </SettingsSidebarButton>
                        <SettingsSidebarButton
                          icon={List}
                          label="All settings"
                          active={settingsIndexOpen}
                          aria-current={settingsIndexOpen ? "page" : undefined}
                          data-testid="settings-index-open"
                          onClick={() => setSettingsIndexOpen(true)}
                        >
                          <span className="truncate text-ui-base">All settings</span>
                        </SettingsSidebarButton>
                      </div>
                    </div>
                  ) : null}
                  {!pagesMode && capabilityTabs ? (
                    <div className="space-y-3">
                      <div className="relative">
                        <Search
                          className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle"
                          aria-hidden="true"
                        />
                        <Input
                          type="search"
                          value={sidebarFilterQuery}
                          onChange={(event) => setSidebarFilterQuery(event.target.value)}
                          placeholder={intl.formatMessage({ id: "settings.sidebar.filterPlaceholder" })}
                          aria-label={intl.formatMessage({ id: "settings.sidebar.filterPlaceholder" })}
                          data-testid="settings-sidebar-filter"
                          className="pl-8 pr-7 text-ui-sm [&::-webkit-search-cancel-button]:hidden"
                        />
                        {sidebarFilterQuery ? (
                          <button
                            type="button"
                            onClick={() => setSidebarFilterQuery("")}
                            aria-label="Clear section filter"
                            className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground"
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      {filteredSettingsSectionGroups.length === 0 ? (
                        <div className="space-y-1.5 px-2.5 py-2 text-ui-sm text-foreground-subtle">
                          <p>{intl.formatMessage({ id: "settings.sidebar.filterEmpty" })}</p>
                          <button
                            type="button"
                            onClick={() => setSidebarFilterQuery("")}
                            className="text-ui-sm font-medium text-brand hover:underline"
                          >
                            Clear filter
                          </button>
                        </div>
                      ) : (
                        filteredSettingsSectionGroups.map((group, groupIndex) => {
                          const groupLabel = intl.formatMessage({
                            id: group.titleId,
                          });
                          const groupLabelId = `settings-sidebar-group-${group.id}`;

                          return (
                            <div
                              key={group.id}
                              role="group"
                              aria-labelledby={groupLabelId}
                              className={cn(
                                "space-y-1",
                                groupIndex > 0 && "pt-2.5",
                              )}
                            >
                              <div
                                id={groupLabelId}
                                className="px-2.5 pb-1 text-ui-sm font-medium text-foreground-subtle"
                              >
                                {groupLabel}
                              </div>
                              {group.sections.map(({ id, icon: Icon, titleId }) => {
                                const isActive = activeSection === id || (capabilityTabs && id === "subagents" && isAgentSection(activeSection));
                                const label = intl.formatMessage({ id: titleId });

                                return (
                                  <Fragment key={id}>
                                    <SettingsSidebarButton
                                      icon={Icon}
                                      label={label}
                                      active={isActive}
                                      aria-current={isActive ? "page" : undefined}
                                      data-testid={testId(TID_SETTINGS_SECTION_NAV, id)}
                                      onClick={() => {
                                        (() => {
                                          setPluginNavigationOrigin(undefined);
                                          setSettingsSectionNavigationVersion((version) => version + 1);
                                          setActiveSettingsSection(id);
                                        })();
                                      }}
                                    >
                                      <span className="truncate text-ui-base">{label}</span>
                                    </SettingsSidebarButton>
                                    {isActive && !isModelSection(id) ? (
                                      <SettingsPageAnchors
                                        entries={settingsPageIndex.entries}
                                        activeKey={settingsPageIndex.activeKey}
                                        onJump={settingsPageIndex.jumpTo}
                                      />
                                    ) : null}
                                  </Fragment>
                                );
                              })}
                            </div>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>

                {/* Importing from other agents has one entry point: Settings → Data & storage. */}
              </nav>
          </aside>
                  <main
                    ref={settingsMainRef}
                    data-focus-area="settings-section"
                    className="min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
                  >
                    {/* One shell (DESIGN.md "Shell and pages"): the page title origin, width and rhythm come from PageShell;
                        the page's own sections are anchors under its row in the navigation column. */}
                    <PageShell
                      data-settings-page-frame=""
                      width={
                        !pagesMode &&
                        (activeSection === "modelLibrary" ||
                          activeSection === "localModels" ||
                          activeSection === "modelEngine" ||
                          activeSection === "autoTune")
                          ? "wide"
                          : "reading"
                      }
                      className="pb-12 pt-6"
                      actions={<div ref={setPageHeaderActionsEl} className="contents" />}
                      title={
                        showActiveSectionTitle || settingsViewOpen ? (
                          <span className="inline-flex flex-wrap items-center gap-3">
                            {settingsIndexOpen
                              ? "All settings"
                              : settingsEssentialsOpen
                                ? intl.formatMessage({ id: "settingsTrust.essentials.nav" })
                                : pagesMode
                                  ? newPageLabel
                                  : activeSectionLabel}
                            {!settingsViewOpen && !hasVisibleSettingsBreadcrumb && activeSectionMeta.titleBadgeId ? (
                              <span className="inline-flex h-5 items-center rounded-full border border-brand px-2 text-ui-xs font-semibold text-brand">
                                {intl.formatMessage({
                                  id: activeSectionMeta.titleBadgeId,
                                })}
                              </span>
                            ) : null}
                          </span>
                        ) : undefined
                      }
                    >
                      <SettingsPageHeaderActionsProvider target={pageHeaderActionsEl}>
                      <div ref={settingsSectionContentRef} className="min-w-0 space-y-8">
                        <SettingsFileUnreadableBanner />
                        <ManagedPolicyNotice />
                        {settingsEssentialsOpen ? (
                          <SettingsEssentials
                            theme={theme}
                            onThemeChange={(nextTheme) => handleFooterThemeChange(nextTheme)}
                            uiFontSizePx={uiFontSizePx}
                            onUiFontSizeChange={(fontSizePx) => setUiFontSizePx(fontSizePx)}
                            notificationEnabled={notificationEnabled}
                            onNotificationEnabledChange={setNotificationEnabled}
                            availableSections={new Set(settingsSections.map((section) => section.id))}
                            onOpenSection={(sectionId) => {
                              setPluginNavigationOrigin(undefined);
                              setSettingsSectionNavigationVersion((version) => version + 1);
                              setActiveSettingsSection(sectionId);
                            }}
                            onOpenIndex={() => setSettingsIndexOpen(true)}
                          />
                        ) : settingsIndexOpen ? (
                          <SettingsIndexList
                            sections={settingsSections.map((section) => ({
                              id: section.id,
                              title: intl.formatMessage({ id: section.contentTitleId ?? section.titleId }),
                            }))}
                            onSelect={(sectionId) => setActiveSettingsSection(sectionId)}
                          />
                        ) : (pagesMode && newPage) || agentSections.length > 0 ? (
                          <>
                          {agentSections.length > 0 ? (
                            <AgentsOverviewSection workspacePath={activeWorkspacePath} workspaceIdentity={activeWorkspaceIdentity} />
                          ) : null}
                          {(agentSections.length > 0 ? agentSections : visiblePageSections).map((id, index, list) => {
                            const sectionLabel = intl.formatMessage({
                              id: settingsSections.find((section) => section.id === id)?.titleId ?? "settings.title",
                            });
                            // A first section named like the page (General inside General, or Privacy & network inside
                            // Privacy & data) repeats the visible page title; keep its heading for aria-labelledby and
                            // the page index, visually hidden.
                            const repeatsPageTitle =
                              showActiveSectionTitle &&
                              (sectionLabel === (pagesMode ? newPageLabel : activeSectionLabel) ||
                                (index === 0 && id === "privacy" && newPage === "privacy"));
                            return (
                            <section
                              key={id}
                              data-settings-page-section={id}
                              aria-labelledby={list.length > 1 ? `settings-page-section-${id}` : undefined}
                              className="min-w-0 scroll-mt-6 space-y-4"
                            >
                              {/* A stacked section's heading is the page's second level (DESIGN.md type roles: panel titles
                                  are semibold), so it reads above the medium-weight sub-headings inside the section. */}
                              {list.length > 1 ? (
                                <h2
                                  id={`settings-page-section-${id}`}
                                  data-settings-page-index-label={
                                    repeatsPageTitle && id === "privacy" ? "Network & offline" : undefined
                                  }
                                  className={
                                    repeatsPageTitle && id !== "privacy"
                                      ? "sr-only"
                                      : cn("text-ui-lg font-semibold text-foreground", index > 0 && "border-t border-border pt-8")
                                  }
                                >
                                  {repeatsPageTitle && id === "privacy" ? "Network & offline" : sectionLabel}
                                </h2>
                              ) : null}
                              {renderSectionBody(id)}
                            </section>
                            );
                          })}
                          </>
                        ) : (
                          <>
                            {movedNote ? (
                              <p data-testid="settings-moved-note" className="text-ui-sm text-foreground-subtle">
                                {intl.formatMessage({ id: "settings.newLayout.movedNote" }, { place: movedNote })}
                              </p>
                            ) : null}
                            {renderSectionBody(activeSection)}
                          </>
                        )}
                      </div>
                      </SettingsPageHeaderActionsProvider>
                    </PageShell>
                  </main>
        </div>
      </SettingsBreadcrumbProvider>
    </div>
  );

  const settingsPage = (
    <SettingsOpenWorkspaceContext.Provider value={allowOpenWorkspace ? (onOpenWorkspace ?? null) : null}>
      <OptionalEngineNoticeProvider active={inModelsGroup}>
        {settingsBody}
      </OptionalEngineNoticeProvider>
    </SettingsOpenWorkspaceContext.Provider>
  );

  if (embedded) return settingsPage;
  return (
    <DesktopWindowFrame
      title={intl.formatMessage({ id: "settings.title" })}
      isDesktop={isDesktop}
      isMacDesktop={isMacDesktop}
    >
      {settingsPage}
    </DesktopWindowFrame>
  );
}

function restoreFocusAfterSettings(previous: HTMLElement | null): void {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const target =
      previous && previous !== document.body && previous.isConnected && previous.getClientRects().length > 0
        ? previous
        : document.querySelector<HTMLElement>('[contenteditable="true"]');
    target?.focus({ preventScroll: true });
  });
}

/** Whether a scroll container has content hidden above (`top`) or below (`bottom`) its viewport. */
function useScrollEdges(ref: RefObject<HTMLElement | null>): { top: boolean; bottom: boolean } {
  const [edges, setEdges] = useState({ top: false, bottom: false });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = element.scrollTop > 1;
      const bottom = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
      setEdges((previous) =>
        previous.top === top && previous.bottom === bottom ? previous : { top, bottom },
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    element.addEventListener("scroll", schedule, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resizeObserver?.observe(element);
    return () => {
      element.removeEventListener("scroll", schedule);
      resizeObserver?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);
  return edges;
}
