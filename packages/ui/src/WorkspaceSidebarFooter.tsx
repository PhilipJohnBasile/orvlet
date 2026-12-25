import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { normalizeInterfaceMode } from "@/lib/interfaceMode.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import type { Theme } from "@/useTheme.js";
import { DesktopCommandIds, TID_APP_MENU_TRIGGER, TID_TASK_SETTINGS_BUTTON } from "@orvlet/shared";
import { RemoteSheet } from "@/v4/remote/RemoteSheet.js";
import { UpdateEverythingDialog } from "@/updates/UpdateEverythingDialog.js";
import {
  ArrowUpCircle,
  BarChart3,
  Info,
  Menu,
  Minus,
  Monitor,
  Moon,
  Plus,
  Radio,
  Settings,
  Sun,
  SunMoon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

const DESKTOP_ZOOM_MIN_LEVEL = -3;
const DESKTOP_ZOOM_MAX_LEVEL = 5;

export const WorkspaceSidebarFooter = memo(function WorkspaceSidebarFooterComponent({
  theme,
  onThemeChange,
  onSettingsButtonClick,
  onUsageClick,

  settingsButtonMode = "settings",
  settingsActive = false,

  isDesktop = false,
  className,
}: {
  theme: Theme;
  onThemeChange: (value: string) => void;
  onSettingsButtonClick?: () => void;
  onUsageClick?: () => void;

  settingsButtonMode?: "settings" | "back";
  /** The Settings page is the active tab; keep its footer entry visibly selected. */
  settingsActive?: boolean;

  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  activeTaskId?: string | null;
  isDesktop?: boolean;
  className?: string;
}) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const interfaceMode = useOrvletStore((state) => state.interfaceMode);
  const setInterfaceMode = useOrvletStore((state) => state.setInterfaceMode);
  const zoomInShortcutLabel = useShortcutCommandLabel("zoomIn");
  const zoomOutShortcutLabel = useShortcutCommandLabel("zoomOut");
  const resetZoomShortcutLabel = useShortcutCommandLabel("resetZoom");
  const settingsShortcutLabel = useShortcutCommandLabel("openSettings");
  // Quick app menu (theme, display density, zoom, updates, about) without a footer wordmark (DESIGN.md "Shell and pages").
  const appMenuContent = (
    <span className="flex min-w-0 items-center gap-2 text-ui-base font-normal text-foreground-subtle">
      <Menu className="size-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{intl.formatMessage({ id: "sidebar.appMenu" })}</span>
    </span>
  );
  const appMenuLabel = intl.formatMessage({ id: "sidebar.appMenu" });
  const settingsButtonLabel = intl.formatMessage({ id: "settings.title" });
  const usageButtonClick = onUsageClick ?? onSettingsButtonClick;
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const [remoteSheetOpen, setRemoteSheetOpen] = useState(false);
  const [updatesDialogOpen, setUpdatesDialogOpen] = useState(false);
  const [desktopZoomLevel, setDesktopZoomLevel] = useState(0);
  const runDesktopZoomCommand = useCallback(
    (command: (typeof DesktopCommandIds)["ZoomIn" | "ZoomOut" | "ResetZoom"]) => {
      void platform.executeDesktopCommand(command);
    },
    [platform],
  );

  useEffect(() => {
    if (!isDesktop) {
      setDesktopZoomLevel(0);
      return;
    }

    let isCancelled = false;
    void platform.getDesktopZoomLevel?.().then((state) => {
      if (!isCancelled && Number.isFinite(state.zoomLevel)) {
        setDesktopZoomLevel(state.zoomLevel);
      }
    });

    const dispose = platform.onDesktopZoomLevelChanged?.((state) => {
      if (Number.isFinite(state.zoomLevel)) {
        setDesktopZoomLevel(state.zoomLevel);
      }
    });

    return () => {
      isCancelled = true;
      dispose?.();
    };
  }, [isDesktop, platform]);

  const canResetDesktopZoom = desktopZoomLevel !== 0;
  const canZoomIn = desktopZoomLevel < DESKTOP_ZOOM_MAX_LEVEL;
  const canZoomOut = desktopZoomLevel > DESKTOP_ZOOM_MIN_LEVEL;
  const zoomPercent = Math.round(Math.pow(1.2, desktopZoomLevel) * 100);
  const activeThemeMode =
    theme === "orvlet-light" || theme === "light"
      ? "orvlet-light"
      : theme === "orvlet-dim" || theme === "dim"
        ? "orvlet-dim"
        : theme === "orvlet-dark" || theme === "dark"
          ? "orvlet-dark"
          : "system";

  return (
    // Because the footer is reused on the Settings page, the page-specific margin is supplied by the caller, avoiding changes to the shared default style.
    <footer className={cn("flex h-9 shrink-0 items-center px-2.5 py-1", className)}>
      <div className="flex w-full min-w-0 items-center justify-between gap-2">
        <DropdownMenu open={appMenuOpen} onOpenChange={setAppMenuOpen}>
          <DropdownMenuTrigger asChild>
            {/* App menu: local preferences and app actions; it does not represent a product account. */}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 min-w-0 flex-1 justify-start gap-2 overflow-hidden rounded-md border-0 pl-1"
              data-testid={TID_APP_MENU_TRIGGER}
              aria-label={appMenuLabel}
            >
              {/* Buttons default to shrink-0 and whitespace-nowrap, so the label would stick out of the footer sidebar.
                Here, both the trigger button and the text column allow shrinking, and only the label itself truncates to a single line. */}
              {appMenuContent}
            </Button>
          </DropdownMenuTrigger>
          {/* Keep the menu content mounted, avoiding rebuilding the menu on every click because of the footer's internal state. */}
          <DropdownMenuContent align="start" className="w-72 p-2" forceMount>
            {/* Inline quick controls: appearance, detail level, and zoom without submenu hunting */}
            <div className="space-y-2.5 px-1 pt-0.5 pb-1.5">
              <div className="space-y-1">
                <div className="text-ui-sm font-medium text-foreground-subtlest">
                  {intl.formatMessage({ id: "settings.themeMode" })}
                </div>
                <div
                  role="radiogroup"
                  aria-label={intl.formatMessage({ id: "settings.themeMode" })}
                  className="grid grid-cols-4 gap-0.5 rounded-lg bg-surface p-0.5"
                >
                  {(
                    [
                      {
                        value: "system",
                        label: "System",
                        fullLabel: intl.formatMessage({ id: "sidebar.settings.systemDefault" }),
                        Icon: Monitor,
                      },
                      {
                        value: "orvlet-light",
                        label: "Light",
                        fullLabel: intl.formatMessage({ id: "sidebar.settings.theme.orvlet-light" }),
                        Icon: Sun,
                      },
                      {
                        value: "orvlet-dim",
                        label: "Dim",
                        fullLabel: intl.formatMessage({ id: "sidebar.settings.theme.orvlet-dim" }),
                        Icon: SunMoon,
                      },
                      {
                        value: "orvlet-dark",
                        label: "Dark",
                        fullLabel: intl.formatMessage({ id: "sidebar.settings.theme.orvlet-dark" }),
                        Icon: Moon,
                      },
                    ] as const
                  ).map(({ value, label, fullLabel, Icon }) => {
                    const active = activeThemeMode === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        title={fullLabel}
                        onClick={() => onThemeChange(value)}
                        className={cn(
                          "flex h-7 items-center justify-center gap-1.5 rounded-md px-1.5 text-ui-xs font-medium transition-colors",
                          active
                            ? "bg-background text-foreground shadow-xs"
                            : "text-foreground-subtle hover:text-foreground",
                        )}
                      >
                        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-ui-sm font-medium text-foreground-subtlest">
                  {intl.formatMessage({ id: "settings.interfaceMode" })}
                </div>
                <div
                  role="radiogroup"
                  aria-label={intl.formatMessage({ id: "settings.interfaceMode" })}
                  className="grid grid-cols-2 gap-0.5 rounded-lg bg-surface p-0.5"
                >
                  {(
                    [
                      { value: "coding", label: intl.formatMessage({ id: "settings.interfaceMode.coding" }) },
                      { value: "office", label: intl.formatMessage({ id: "settings.interfaceMode.office" }) },
                    ] as const
                  ).map(({ value, label }) => {
                    const active = interfaceMode === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setInterfaceMode(normalizeInterfaceMode(value))}
                        className={cn(
                          "flex h-7 items-center justify-center rounded-md px-2 text-ui-xs font-medium transition-colors",
                          active
                            ? "bg-background text-foreground shadow-xs"
                            : "text-foreground-subtle hover:text-foreground",
                        )}
                      >
                        <span className="truncate">{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {isDesktop ? (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-ui-sm font-medium text-foreground-subtlest">
                    {intl.formatMessage({ id: "sidebar.settings.interfaceZoom" })}
                  </span>
                  <div className="inline-flex items-center gap-0.5 rounded-lg bg-surface p-0.5">
                    <button
                      type="button"
                      disabled={!canZoomOut}
                      title={`${intl.formatMessage({ id: "titleBar.menu.view.zoomOut" })} (${zoomOutShortcutLabel})`}
                      aria-label={intl.formatMessage({ id: "titleBar.menu.view.zoomOut" })}
                      onClick={() => runDesktopZoomCommand(DesktopCommandIds.ZoomOut)}
                      className="inline-flex size-6 items-center justify-center rounded-md text-foreground-subtle transition-colors hover:bg-background hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                    >
                      <Minus className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={!canResetDesktopZoom}
                      title={`${intl.formatMessage({ id: "titleBar.menu.view.actualSize" })} (${resetZoomShortcutLabel})`}
                      aria-label={intl.formatMessage({ id: "titleBar.menu.view.actualSize" })}
                      onClick={() => runDesktopZoomCommand(DesktopCommandIds.ResetZoom)}
                      className="min-w-12 rounded-md px-1.5 py-0.5 text-center text-ui-xs font-medium tabular-nums text-foreground transition-colors hover:bg-background disabled:opacity-70"
                    >
                      {zoomPercent}%
                    </button>
                    <button
                      type="button"
                      disabled={!canZoomIn}
                      title={`${intl.formatMessage({ id: "titleBar.menu.view.zoomIn" })} (${zoomInShortcutLabel})`}
                      aria-label={intl.formatMessage({ id: "titleBar.menu.view.zoomIn" })}
                      onClick={() => runDesktopZoomCommand(DesktopCommandIds.ZoomIn)}
                      className="inline-flex size-6 items-center justify-center rounded-md text-foreground-subtle transition-colors hover:bg-background hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <DropdownMenuSeparator />
            <DropdownMenuLabel className="pt-1">Workspace</DropdownMenuLabel>
            <DropdownMenuItem onSelect={usageButtonClick}>
              <BarChart3 className="size-4" aria-hidden="true" />
              <span>{intl.formatMessage({ id: "settings.usage.tab.appUsage" })}</span>
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="remote-sheet-open" onSelect={() => setRemoteSheetOpen(true)}>
              <Radio className="size-4" aria-hidden="true" />
              <span>Remote &amp; channels</span>
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="update-everything-open" onSelect={() => setUpdatesDialogOpen(true)}>
              <ArrowUpCircle className="size-4" aria-hidden="true" />
              <span>Updates…</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {settingsButtonMode === "settings" && onSettingsButtonClick ? (
              <DropdownMenuItem onSelect={onSettingsButtonClick}>
                <Settings className="size-4" aria-hidden="true" />
                <span>{intl.formatMessage({ id: "settings.title" })}</span>
                {settingsShortcutLabel ? (
                  <DropdownMenuShortcut>{settingsShortcutLabel}</DropdownMenuShortcut>
                ) : null}
              </DropdownMenuItem>
            ) : null}
            {isDesktop ? (
              <DropdownMenuItem onSelect={() => void platform.executeDesktopCommand(DesktopCommandIds.ShowAbout)}>
                <Info className="size-4" aria-hidden="true" />
                <span>{intl.formatMessage({ id: "titleBar.menu.help.about" })}</span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {/* In Settings the gear would mean "back"; the labelled Back button at the top does that instead. */}
        {settingsButtonMode === "settings" ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <ControlHintTooltip title={settingsButtonLabel}>
            <Button
              type="button"
              variant="ghost"
              size="default"
              data-testid={TID_TASK_SETTINGS_BUTTON}
              aria-label={settingsButtonLabel}
              aria-current={settingsActive ? "page" : undefined}
              disabled={!onSettingsButtonClick}
              onClick={onSettingsButtonClick}
              className={cn(
                "h-6 gap-1.5 rounded-md border-0 px-2.5 text-foreground-subtle hover:bg-hover hover:text-foreground",
                settingsActive && "sidebar-row-selected font-medium text-foreground",
              )}
            >
              <Settings className="size-4" />
              <span className="text-ui-base">{settingsButtonLabel}</span>
            </Button>
          </ControlHintTooltip>
        </div>
        ) : null}
      </div>
      <RemoteSheet open={remoteSheetOpen} onOpenChange={setRemoteSheetOpen} />
      <UpdateEverythingDialog open={updatesDialogOpen} onOpenChange={setUpdatesDialogOpen} />
    </footer>
  );
});
