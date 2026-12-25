/* oxlint-disable eslint(max-lines) -- The Browser Use toggle, Chrome data import and data clearing share one pending/failure state machine; splitting it would widen the recovery boundaries. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import type {
  BrowserCookieImportSource,
  ChromeBrowserDataImportResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useLocalManagedPolicy } from "@/hooks/useLocalManagedPolicy.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletSessionService } from "@/hooks/useOrvletSessionService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/orvletDraftSkillInvalidation.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import { useSkillStore } from "@/store/skillStore.js";
import { formatImportSummary } from "./browserImportSummary.js";
import {
  BrowserProfileImportDetail,
  BrowserProfileImportSourceSelect,
} from "./BrowserProfileImportDetail.js";
import { SharedBrowserProfileGroup } from "./SharedBrowserProfileGroup.js";
import { UserChromeSettingsGroup } from "./UserChromeSettingsGroup.js";
import { LinkRoutingSettingsGroup } from "./LinkRoutingSettingsGroup.js";
import { BrowserAgentPermissionsGroup } from "./BrowserAgentPermissionsGroup.js";
import { SitePermissionsSettingsGroup } from "./SitePermissionsSettingsGroup.js";
import { BrowserDownloadsSettingsGroup } from "./BrowserDownloadsSettingsGroup.js";
import { BrowserHistorySettingsGroup } from "./BrowserHistorySettingsGroup.js";
import { BrowserSavedPasswordsSettingsGroup } from "@/settings/BrowserSavedPasswordsSettingsGroup.js";
import { BrowserExtensionsSettingsGroup } from "@/settings/BrowserExtensionsSettingsGroup.js";
import { BrowserMemorySettingsGroup } from "./BrowserMemorySettings.js";

// The bundled plugin id is fixed local data (plugin name @ bundled marketplace), not a vendor service.
const BROWSER_USE_PLUGIN_ID = "browser-use@orvlet-plugins-official";

function detectDesktopHostPlatform(isMacDesktop?: boolean): string {
  if (isMacDesktop) return "darwin";
  if (typeof navigator === "undefined") return "";
  if (/Win/i.test(navigator.userAgent)) return "win32";
  if (/Mac/i.test(navigator.userAgent)) return "darwin";
  if (/Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent)) return "linux";
  return "";
}

interface BrowserSettingsSectionProps {
  isDesktop: boolean;
  isMacDesktop?: boolean;
  hostPlatform?: string;
  workspacePath?: string | null;
  workspaceIdentity?: string;
  embeddedBrowserAllowInsecureCertificates?: boolean;
  onEmbeddedBrowserAllowInsecureCertificatesChange?: (enabled: boolean) => Promise<void>;
}

type BrowserDataOperation = "import" | "clear-cache" | "clear-all" | null;

function BrowserOperationButton({
  children,
  disabled,
  operation,
  pendingOperation,
  variant = "outline",
  testId,
  onClick,
}: {
  children: ReactNode;
  disabled: boolean;
  operation: Exclude<BrowserDataOperation, null>;
  pendingOperation: BrowserDataOperation;
  variant?: "outline" | "destructive";
  testId?: string;
  onClick: () => void;
}) {
  const pending = pendingOperation === operation;
  return (
    <Button
      type="button"
      size="lg"
      variant={variant}
      disabled={disabled || pendingOperation !== null}
      data-testid={testId}
      onClick={onClick}
      className="min-w-24"
    >
      {pending ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
      {children}
    </Button>
  );
}

export function BrowserSettingsSection({
  isDesktop,
  isMacDesktop,
  hostPlatform,
  workspacePath,
  workspaceIdentity,
  embeddedBrowserAllowInsecureCertificates = false,
  onEmbeddedBrowserAllowInsecureCertificatesChange = async () => {},
}: BrowserSettingsSectionProps) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const importPolicy = useLocalManagedPolicy("cookieImport");
  const { pluginManagementService, skillsService } = useServices();
  const orvletSessionService = useOrvletSessionService(
    workspacePath ?? undefined,
    undefined,
    workspaceIdentity,
  );
  const browserUsePlugin = usePluginManagementStore((state) =>
    state.plugins.find((plugin) => plugin.id === BROWSER_USE_PLUGIN_ID),
  );
  const loading = usePluginManagementStore((state) => state.loading);
  const pluginError = usePluginManagementStore((state) => state.error);
  const togglingPluginId = usePluginManagementStore((state) => state.togglingPluginId);
  const initializePlugins = usePluginManagementStore((state) => state.initialize);
  const setPluginEnabled = usePluginManagementStore((state) => state.setEnabled);
  const refreshSkills = useSkillStore((state) => state.refresh);
  const skillStoreWorkspacePath = useSkillStore((state) => state.workspacePath);
  const skillStoreWorkspaceIdentity = useSkillStore((state) => state.workspaceIdentity);
  const [pendingOperation, setPendingOperation] = useState<BrowserDataOperation>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  // Importing sign-in state lets the agent act on those sites as the user, so it always needs explicit confirmation.
  const [confirmImport, setConfirmImport] = useState(false);
  const [importSource, setImportSource] = useState<BrowserCookieImportSource>("chromium");
  const [lastImportResult, setLastImportResult] = useState<ChromeBrowserDataImportResult | null>(
    null,
  );
  const normalizedWorkspaceIdentity = workspaceIdentity?.trim() || null;
  const effectivePlatform =
    hostPlatform?.trim() || (isDesktop ? detectDesktopHostPlatform(isMacDesktop) : "");
  const isMacHost = isDesktop && Boolean(isMacDesktop || effectivePlatform === "darwin");
  const isWindowsHost = isDesktop && effectivePlatform === "win32";
  const effectiveImportSource: BrowserCookieImportSource =
    !isMacHost && importSource === "safari" ? "chromium" : importSource;
  const nativeActionsAvailable =
    isDesktop &&
    typeof platform.importChromeBrowserData === "function" &&
    typeof platform.clearEmbeddedBrowserData === "function";

  useEffect(() => {
    if (!workspacePath) return;
    void initializePlugins({
      workspacePath,
      workspaceIdentity,
      pluginService: pluginManagementService,
    });
  }, [initializePlugins, pluginManagementService, workspaceIdentity, workspacePath]);

  const refreshAfterPluginChange = useCallback(async () => {
    await invalidateDeferredDraftSessionForSkillChange({
      orvletSessionService,
      workspacePath,
      workspaceIdentity: normalizedWorkspaceIdentity ?? undefined,
      reason: "settings-browser-use-plugin-enabled",
    });
    if (
      workspacePath &&
      skillStoreWorkspacePath === workspacePath &&
      skillStoreWorkspaceIdentity === normalizedWorkspaceIdentity
    ) {
      await refreshSkills(skillsService, normalizedWorkspaceIdentity ?? undefined);
    }
  }, [
    normalizedWorkspaceIdentity,
    refreshSkills,
    skillStoreWorkspaceIdentity,
    skillStoreWorkspacePath,
    skillsService,
    workspacePath,
    orvletSessionService,
  ]);

  const handleBrowserEnabledChange = useCallback(
    async (enabled: boolean) => {
      await setPluginEnabled(BROWSER_USE_PLUGIN_ID, enabled, pluginManagementService);
      const refreshedPlugin = usePluginManagementStore
        .getState()
        .plugins.find((plugin) => plugin.id === BROWSER_USE_PLUGIN_ID);
      if (refreshedPlugin?.enabled === enabled) {
        await refreshAfterPluginChange();
        toast(
          intl.formatMessage({
            id: enabled
              ? "settings.browser.control.enabledToast"
              : "settings.browser.control.disabledToast",
          }),
        );
      }
    },
    [intl, pluginManagementService, refreshAfterPluginChange, setPluginEnabled],
  );

  const handleImport = useCallback(async () => {
    if (!platform.importChromeBrowserData || !importPolicy.allowed) return;
    setConfirmImport(false);
    setPendingOperation("import");
    try {
      const result = await platform.importChromeBrowserData({ source: effectiveImportSource });
      setLastImportResult(result);
      toast(formatImportSummary(result, intl.formatMessage), {
        durationMs: 5000,
      });
    } catch (error) {
      logger.error("[browser-settings] Browser profile import failed", {
        error: error instanceof Error ? error.message : String(error),
        source: effectiveImportSource,
      });
      toast(intl.formatMessage({ id: "settings.browser.import.failed" }));
    } finally {
      setPendingOperation(null);
    }
  }, [effectiveImportSource, importPolicy.allowed, intl, platform]);

  const handleOpenFullDiskAccess = useCallback(() => {
    void platform.openPrivacyAndSecuritySettings?.("fullDiskAccess").catch((error: unknown) => {
      logger.warn("[browser-settings] Opening Privacy & Security settings failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, [platform]);

  const handleClear = useCallback(
    async (mode: "cache" | "all") => {
      if (!platform.clearEmbeddedBrowserData) return;
      setPendingOperation(mode === "cache" ? "clear-cache" : "clear-all");
      try {
        const result = await platform.clearEmbeddedBrowserData(mode);
        toast(
          intl.formatMessage({
            id: result.success
              ? mode === "cache"
                ? "settings.browser.clearCache.success"
                : "settings.browser.clearAll.success"
              : "settings.browser.clear.failed",
          }),
        );
      } catch (error) {
        logger.error("[browser-settings] Clearing built-in browser data failed", {
          error: error instanceof Error ? error.message : String(error),
          mode,
        });
        toast(intl.formatMessage({ id: "settings.browser.clear.failed" }));
      } finally {
        setPendingOperation(null);
        setConfirmClearAll(false);
      }
    },
    [intl, platform],
  );

  const pluginTogglePending = togglingPluginId === BROWSER_USE_PLUGIN_ID;
  const pluginUnavailable = !workspacePath || loading || !browserUsePlugin;
  const operationDisabled = !nativeActionsAvailable;
  const importDisabled = operationDisabled || isWindowsHost || !importPolicy.allowed;

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <SettingsGroupCard>
          <SettingsRow
            label={intl.formatMessage({ id: "settings.browser.control.title" })}
            description={intl.formatMessage({
              id: "settings.browser.control.description",
            })}
            control={
              <Switch
                aria-label={intl.formatMessage({
                  id: "settings.browser.control.title",
                })}
                checked={browserUsePlugin?.enabled === true}
                disabled={pluginUnavailable || pluginTogglePending}
                onCheckedChange={(checked) => void handleBrowserEnabledChange(checked)}
              />
            }
            detail={
              <div className="space-y-1">
                <div className="text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.browser.control.capabilities" })}
                </div>
                {pluginError ? (
                  <div className="text-ui-base text-destructive">{pluginError}</div>
                ) : null}
              </div>
            }
          />
          {/* Importing sign-in state belongs with the Browser Use toggle; destructive clearing stays in "Browser data". */}
          <SettingsRow
            label={intl.formatMessage({ id: "settings.browser.import.title" })}
            description={intl.formatMessage({
              id: "settings.browser.import.description",
            })}
            control={
              <div className="flex flex-wrap items-center gap-2">
                <BrowserProfileImportSourceSelect
                  value={effectiveImportSource}
                  isMacHost={isMacHost}
                  disabled={importDisabled || pendingOperation !== null}
                  onChange={setImportSource}
                />
                <BrowserOperationButton
                  operation="import"
                  pendingOperation={pendingOperation}
                  disabled={importDisabled}
                  testId="browser-import-action-button"
                  onClick={() => setConfirmImport(true)}
                >
                  {intl.formatMessage({ id: "settings.browser.import.action" })}
                </BrowserOperationButton>
              </div>
            }
            detail={
              <>
                {importPolicy.statusMessage ? (
                  <p role="status" className="text-ui-base text-foreground-subtle" data-testid="browser-import-managed">
                    {importPolicy.statusMessage}
                  </p>
                ) : null}
                <BrowserProfileImportDetail
                  importSource={effectiveImportSource}
                  isMacHost={isMacHost}
                  isWindowsHost={isWindowsHost}
                  canOpenPrivacySettings={typeof platform.openPrivacyAndSecuritySettings === "function"}
                  onOpenFullDiskAccess={handleOpenFullDiskAccess}
                  lastImportResult={lastImportResult}
                />
              </>
            }
          />
        </SettingsGroupCard>
      </section>

      {isDesktop ? (
        <SharedBrowserProfileGroup
          projectKey={normalizedWorkspaceIdentity ?? workspacePath ?? null}
        />
      ) : null}

      {isDesktop ? <UserChromeSettingsGroup /> : null}

      {isDesktop ? <LinkRoutingSettingsGroup /> : null}

      {isDesktop ? <BrowserAgentPermissionsGroup /> : null}

      {isDesktop ? <SitePermissionsSettingsGroup /> : null}

      {isDesktop ? <BrowserHistorySettingsGroup /> : null}
      {isDesktop ? <BrowserDownloadsSettingsGroup /> : null}

      {isDesktop ? <BrowserSavedPasswordsSettingsGroup /> : null}

      {isDesktop ? <BrowserExtensionsSettingsGroup /> : null}

      {isDesktop ? <BrowserMemorySettingsGroup /> : null}

      {/* The certificate strategy is only available when the desktop end has a built-in browser; changes are applied by main at Session startup and require a restart to take effect. */}
      {isDesktop ? (
        <section className="space-y-3">
          <h3 className="text-ui-lg font-semibold text-foreground">
            {intl.formatMessage({ id: "settings.browser.security.section" })}
          </h3>
          <SettingsGroupCard>
            <SettingsRow
              label={intl.formatMessage({
                id: "settings.embeddedBrowserAllowInsecureCertificates",
              })}
              description={intl.formatMessage({
                id: "settings.embeddedBrowserAllowInsecureCertificatesDescription",
              })}
              control={
                <Switch
                  aria-label={intl.formatMessage({
                    id: "settings.embeddedBrowserAllowInsecureCertificates",
                  })}
                  checked={embeddedBrowserAllowInsecureCertificates}
                  onCheckedChange={(checked) => {
                    void onEmbeddedBrowserAllowInsecureCertificatesChange(checked);
                  }}
                />
              }
            />
          </SettingsGroupCard>
        </section>
      ) : null}

      <section className="space-y-3">
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.browser.data.section" })}
        </h3>
        {!nativeActionsAvailable ? (
          <div className="rounded-lg border border-border bg-card px-4 py-3 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.browser.desktopOnly" })}
          </div>
        ) : null}
        <SettingsGroupCard>
          <SettingsRow
            label={intl.formatMessage({
              id: "settings.browser.clearCache.title",
            })}
            description={intl.formatMessage({
              id: "settings.browser.clearCache.description",
            })}
            control={
              <BrowserOperationButton
                operation="clear-cache"
                pendingOperation={pendingOperation}
                disabled={operationDisabled}
                onClick={() => void handleClear("cache")}
              >
                {intl.formatMessage({
                  id: "settings.browser.clearCache.action",
                })}
              </BrowserOperationButton>
            }
          />
          <SettingsRow
            label={intl.formatMessage({
              id: "settings.browser.clearAll.title",
            })}
            description={intl.formatMessage({
              id: "settings.browser.clearAll.description",
            })}
            control={
              <BrowserOperationButton
                operation="clear-all"
                pendingOperation={pendingOperation}
                disabled={operationDisabled}
                variant="destructive"
                onClick={() => setConfirmClearAll(true)}
              >
                {intl.formatMessage({ id: "settings.browser.clearAll.action" })}
              </BrowserOperationButton>
            }
          />
        </SettingsGroupCard>
      </section>

      <AlertDialog open={confirmImport} onOpenChange={setConfirmImport}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({ id: "settings.browser.import.confirmTitle" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({ id: "settings.browser.import.confirmDescription" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pendingOperation !== null}>
              {intl.formatMessage({ id: "common.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={importDisabled || pendingOperation !== null}
              onClick={(event) => {
                event.preventDefault();
                void handleImport();
              }}
            >
              {intl.formatMessage({ id: "settings.browser.import.confirmAction" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmClearAll} onOpenChange={setConfirmClearAll}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({
                id: "settings.browser.clearAll.confirmTitle",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({
                id: "settings.browser.clearAll.confirmDescription",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pendingOperation !== null}>
              {intl.formatMessage({ id: "common.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pendingOperation !== null}
              onClick={(event) => {
                event.preventDefault();
                void handleClear("all");
              }}
            >
              {pendingOperation === "clear-all" ? (
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              {intl.formatMessage({
                id: "settings.browser.clearAll.confirmAction",
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
