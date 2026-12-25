import { logger } from "@/logger.js";

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "migration"
  | "browser"
  | "webSearch"
  | "modelProvider"
  | "memory"
  | "plugin"
  | "mcp"
  | "mcpApps"
  | "skill"
  | "plugins"
  | "usage"
  | "subagents"
  | "codingAgents"
  | "commands"
  | "hooks"
  | "extensions"
  | "appCli"
  | "commandSandbox"
  | "environments"
  | "evaluations"
  | "modelComparisons"
  | "decisionPlayground"
  | "media"
  | "workspaceFileSearch"
  | "automations"
  | "shortcuts"
  | "learnedShortcuts"
  | "terminal"
  | "workspaceDependencies"
  | "privacy"
  | "dataStorage"
  | "diagnostics"
  | "localModels"
  | "modelLibrary" | "modelEngine" | "autoTune" | "modelMedia" | "modelLab"
  | "weightSpace"
  | "engineApi"
  | "computerUse"
  | "voice"
  | "connectors"
  | "remoteControl"
  | "messagingChannels"
  | "dot"
  | "sidecars"
  | "instructionsRules"
  | "knowledge"
  | "codeMap"
  | "repoWiki"
  | "insights"
  | "shareSetup"
  | "agentBehavior"
  | "personalization"
  | "git"
  | "projectFolders"
  | "filesFolder"
  | "whatsNew"
  | "secrets"
  | "experimental"
  | "auditLog"
  | "advanced";

type SettingsPluginTabTarget = "plugins" | "mcps" | "skills" | "commands";
type SettingsPluginNavigationOrigin = "plugin-store";

const SETTINGS_SECTION_INTENT_KEY = "orvlet-settings-section-intent",
  SETTINGS_PLUGIN_TAB_INTENT_KEY = "orvlet-settings-plugin-tab-intent",
  SETTINGS_PLUGIN_ORIGIN_INTENT_KEY = "orvlet-settings-plugin-origin-intent",
  SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY = "orvlet-settings-plugin-scope-key-intent";
const SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY = "orvlet-settings-model-provider-id-intent";
const SETTINGS_SECTION_INTENT_EVENT = "orvlet:settings-section-intent",
  SETTINGS_LAST_SECTION_STORAGE_KEY = "orvlet-settings-last-section";
const HIDDEN_SETTINGS_SECTIONS = new Set<SettingsSectionId>([
  // "automations" is visible again: it holds the pull request and trigger settings, while the
  // automation list stays in the Automations view (specs/automation-triggers.md).
  // The old plugins market has moved from the setup page; retain id Only used for migratory historical preferences and old calls.
  "plugins",
]);

interface SettingsSectionIntentEventDetail {
  section: SettingsSectionId;
  pluginTab?: SettingsPluginTabTarget;
  pluginOrigin?: SettingsPluginNavigationOrigin;
  pluginScopeKey?: string;
  modelProviderId?: string;
}

export interface SettingsModelProviderTarget {
  providerId: string;
}

/** Sections a stored or requested id may name (Experimental and Audit log are reached only by navigation). */
const RESTORABLE_SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsSectionId>([
  "general", "appearance", "migration", "browser", "webSearch", "modelProvider", "memory",
  "plugin", "mcp", "mcpApps", "skill", "plugins", "usage", "subagents", "codingAgents", "commands",
  "hooks", "extensions", "appCli", "commandSandbox", "environments", "evaluations", "modelComparisons", "decisionPlayground",
  "media", "workspaceFileSearch", "automations", "shortcuts", "learnedShortcuts", "terminal", "workspaceDependencies",
  "privacy", "dataStorage", "diagnostics", "localModels", "modelLibrary", "modelEngine", "autoTune", "modelMedia", "modelLab", "weightSpace", "engineApi",
  "computerUse", "voice", "connectors", "remoteControl", "messagingChannels", "dot", "sidecars",
  "instructionsRules", "knowledge", "codeMap", "repoWiki", "insights", "shareSetup", "agentBehavior", "personalization", "git",
  "projectFolders", "filesFolder", "whatsNew", "secrets", "advanced",
]);

function isSettingsSectionId(value: string): value is SettingsSectionId {
  return RESTORABLE_SETTINGS_SECTIONS.has(value);
}

export function isSettingsSectionEnabled(section: SettingsSectionId): boolean {
  return !HIDDEN_SETTINGS_SECTIONS.has(section);
}

export function resolveSettingsSection(
  section: SettingsSectionId,
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  if (section === "plugins") return "plugin";
  return isSettingsSectionEnabled(section) ? section : fallbackSection;
}

function getLocalStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch (error) {
    // Part of WebView / Moving remote control container may be disabled localStorage.
    // Set Page Division Memory only UI Preferably, when storage is unavailable, the default entrance should not be blocked by opening the settings page.
    logger.warn("[settingsNavigation] localStorage Unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function readLastSettingsSectionPreference(
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  const storage = getLocalStorage();
  if (!storage) {
    return fallbackSection;
  }

  try {
    const raw = storage.getItem(SETTINGS_LAST_SECTION_STORAGE_KEY);
    // previous section id has been incorporated plugin; Moves the persistence value to avoid continuing to disseminate the semantics of the historical route.
    if (raw === "plugins") {
      storage.setItem(SETTINGS_LAST_SECTION_STORAGE_KEY, "plugin");
      setPendingPluginTab("plugins");
      return "plugin";
    }
    if (raw === "skills") {
      storage.setItem(SETTINGS_LAST_SECTION_STORAGE_KEY, "skill");
      return "skill";
    }
    // The old version of the code preview has been merged with the "look back" and keeps the migration semantics of where the user last stayed.
    if (raw === "codePreview") {
      storage.setItem(SETTINGS_LAST_SECTION_STORAGE_KEY, "appearance");
      return "appearance";
    }
    if (raw && isSettingsSectionId(raw)) {
      return resolveSettingsSection(raw, fallbackSection);
    }
    if (raw !== null) {
      storage.removeItem(SETTINGS_LAST_SECTION_STORAGE_KEY);
    }
  } catch (error) {
    logger.warn("[settingsNavigation] Last setup division failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return fallbackSection;
}

const SETTINGS_SECTION_CHANGE_EVENT = "orvlet:settings-section-change";

export function readLastSettingsSection(
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  return readLastSettingsSectionPreference(fallbackSection);
}

export function addSettingsSectionChangeListener(
  listener: (section: SettingsSectionId) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handle = (event: Event) => {
    const section = (event as CustomEvent<{ section?: SettingsSectionId }>).detail?.section;
    if (section && isSettingsSectionId(section)) listener(section);
  };
  window.addEventListener(SETTINGS_SECTION_CHANGE_EVENT, handle);
  window.addEventListener(SETTINGS_SECTION_INTENT_EVENT, handle);
  return () => {
    window.removeEventListener(SETTINGS_SECTION_CHANGE_EVENT, handle);
    window.removeEventListener(SETTINGS_SECTION_INTENT_EVENT, handle);
  };
}

export function writeLastSettingsSectionPreference(section: SettingsSectionId): void {
  const resolvedSection = resolveSettingsSection(section);
  const storage = getLocalStorage();
  if (storage) {
    try {
      storage.setItem(SETTINGS_LAST_SECTION_STORAGE_KEY, resolvedSection);
    } catch (error) {
      logger.warn("[settingsNavigation] Write in the last setup division failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (typeof window !== "undefined") {
    queueMicrotask(() => {
      window.dispatchEvent(
        new CustomEvent(SETTINGS_SECTION_CHANGE_EVENT, { detail: { section: resolvedSection } }),
      );
    });
  }
}

export function consumeInitialSettingsSection(
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  const lastSection = readLastSettingsSectionPreference(fallbackSection);
  // Usually open the page before setting up consumePendingSettingsSection of fallback Writing to death
  // modelProvider likewise gives no clear intent to go to the "model provider". Here first read the last-visited section,
  // again to give quickpick / This type of one-time intention of the management model covers it, retaining the direct meaning of the visible entrance.
  return resolveSettingsSection(consumePendingSettingsSection(lastSection), lastSection);
}

export function setPendingSettingsSection(section: SettingsSectionId): void {
  setPendingSettingsSectionIntent(section);
}

export function setPendingSettingsUsageIntent(): void {
  // Statistical entrance is only responsible for opening Usage Not compulsory to cover the specific statistics that users want to see tab.
  setPendingSettingsSectionIntent("usage");
}

export function setPendingSettingsPluginIntent(
  tab: SettingsPluginTabTarget,
  options: {
    origin?: SettingsPluginNavigationOrigin;
    scopeKey?: string;
  } = {},
): void {
  const section =
    tab === "mcps"
      ? "mcp"
      : tab === "skills"
        ? "skill"
        : tab === "commands"
          ? "commands"
          : "plugin";
  setPendingSettingsSectionIntent(section, {
    pluginTab: tab === "plugins" ? tab : undefined,
    pluginOrigin: options.origin,
    pluginScopeKey: options.scopeKey,
  });
}

export function setPendingSettingsSectionIntent(
  section: SettingsSectionId,
  options: {
    pluginTab?: SettingsPluginTabTarget;
    pluginOrigin?: SettingsPluginNavigationOrigin;
    pluginScopeKey?: string;
    modelProviderId?: string;
    } = {},
): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.sessionStorage.setItem(SETTINGS_SECTION_INTENT_KEY, section);
    if (options.pluginTab) {
      window.sessionStorage.setItem(SETTINGS_PLUGIN_TAB_INTENT_KEY, options.pluginTab);
    } else {
      window.sessionStorage.removeItem(SETTINGS_PLUGIN_TAB_INTENT_KEY);
    }
    if (options.pluginOrigin) {
      window.sessionStorage.setItem(SETTINGS_PLUGIN_ORIGIN_INTENT_KEY, options.pluginOrigin);
    } else {
      window.sessionStorage.removeItem(SETTINGS_PLUGIN_ORIGIN_INTENT_KEY);
    }
    const normalizedPluginScopeKey = options.pluginScopeKey?.trim();
    if (normalizedPluginScopeKey) {
      window.sessionStorage.setItem(SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY, normalizedPluginScopeKey);
    } else {
      window.sessionStorage.removeItem(SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY);
    }
    if (options.modelProviderId) {
      window.sessionStorage.setItem(SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY, options.modelProviderId);
    } else {
      window.sessionStorage.removeItem(SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY);
    }
  } catch {
    // Ignoring the browser storage unusual, does not affect the main process.
  }

  // The settings page is not reloaded when it is opened; it only writes to sessionStorage, so no subscribers will respond.
  // With the window, add the custom event, allow it to be opened SettingsPage You can jump immediately quickpick Identifying the division.
  window.dispatchEvent(
    new CustomEvent<SettingsSectionIntentEventDetail>(SETTINGS_SECTION_INTENT_EVENT, {
      detail: {
        section,
        pluginTab: options.pluginTab,
        pluginOrigin: options.pluginOrigin,
        pluginScopeKey: options.pluginScopeKey?.trim() || undefined,
        modelProviderId: options.modelProviderId,
      },
    }),
  );
}

function clearPendingSettingsSectionIntent(): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.sessionStorage.removeItem(SETTINGS_SECTION_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_TAB_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_ORIGIN_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY);
  } catch {
    // Ignoring the browser storage unusual, does not affect the main process.
  }
}

function consumePendingSettingsSection(
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  if (typeof window === "undefined") {
    return fallbackSection;
  }

  try {
    const raw = window.sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY);
    if (raw !== null) {
      window.sessionStorage.removeItem(SETTINGS_SECTION_INTENT_KEY);
    }

    if (raw === "skills") {
      // previous Skills Use of Repeat id; Migration to the current independence skill The Division.
      return "skill";
    }
    if (raw && isSettingsSectionId(raw)) {
      return resolveSettingsSection(raw, fallbackSection);
    }
  } catch {
    // Ignoring the browser storage unusual, does not affect the main process.
  }

  return fallbackSection;
}

function setPendingPluginTab(tab: SettingsPluginTabTarget): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(SETTINGS_PLUGIN_TAB_INTENT_KEY, tab);
  } catch {
    // Ignoring the browser storage unusual, does not affect the page opening settings.
  }
}

export function consumePendingSettingsPluginTab(): SettingsPluginTabTarget | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem(SETTINGS_PLUGIN_TAB_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_TAB_INTENT_KEY);
    return raw === "plugins" || raw === "mcps" || raw === "skills" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function consumePendingSettingsPluginOrigin(): SettingsPluginNavigationOrigin | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem(SETTINGS_PLUGIN_ORIGIN_INTENT_KEY);
    return raw === "plugin-store" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function consumePendingSettingsPluginScopeKey(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem(SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY);
    return raw?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function clearPendingSettingsPluginScopeKey(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_SCOPE_KEY_INTENT_KEY);
  } catch {
    // Ignoring the browser storage unusual, does not affect the main process.
  }
}

export function clearPendingSettingsPluginOrigin(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(SETTINGS_PLUGIN_ORIGIN_INTENT_KEY);
  } catch {
    // Ignoring the browser storage unusual, does not affect the page opening settings.
  }
}


export function consumePendingSettingsModelProviderTarget():
  | SettingsModelProviderTarget
  | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  try {
    const providerId = window.sessionStorage.getItem(SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY);
    window.sessionStorage.removeItem(SETTINGS_MODEL_PROVIDER_ID_INTENT_KEY);
    if (!providerId?.trim()) {
      return undefined;
    }
    return {
      providerId: providerId.trim(),
    };
  } catch {
    // Ignoring the browser storage unusual, does not affect the main process.
    return undefined;
  }
}

export function addPendingSettingsSectionListener(
  listener: (section: SettingsSectionId, detail?: SettingsSectionIntentEventDetail) => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handleIntent = (event: Event) => {
    const detail = (event as CustomEvent<SettingsSectionIntentEventDetail>).detail;
    if (detail?.section && isSettingsSectionId(detail.section)) {
      // When the settings page has been opened, the event has already carried this jumping intention.
      // Synchronize to clean sessionStorage, To avoid the user then cut to another section and after leaving,
      // The next time it is old again pending The intention is to cover the “last stay section”.
      clearPendingSettingsSectionIntent();
      listener(detail.section, detail);
    }
  };

  window.addEventListener(SETTINGS_SECTION_INTENT_EVENT, handleIntent);
  return () => {
    window.removeEventListener(SETTINGS_SECTION_INTENT_EVENT, handleIntent);
  };
}
