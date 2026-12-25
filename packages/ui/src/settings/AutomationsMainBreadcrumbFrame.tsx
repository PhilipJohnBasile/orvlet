import { useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { WindowBar } from "@/app-shell/WindowBar.js";
import { WorkspaceHelpMenuButton } from "@/WorkspaceHelpMenuButton.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  SettingsBreadcrumbProvider,
  SettingsHeaderBreadcrumb,
  type SettingsBreadcrumbItem,
} from "@/settings/SettingsHeaderBreadcrumb.js";

/**
 * Every full-page destination (Schedules, Agent Manager, Studio, Rooms, Work chat, Plugin Marketplace, Remote files)
 * sits under the one window bar (DESIGN.md "Shell and pages"). It does not go through SettingsPage, so this frame
 * provides the breadcrumb contract the pages report into: the bar shows the page title, or the title plus the
 * reported sub-items.
 */
export function AutomationsMainBreadcrumbFrame({
  ariaLabel,
  children,
  barClassName,
  sectionLabel,
  hideRootTitle = false,
  rootTitleAsSpan = false,
  onBackToWorkspace,
}: {
  ariaLabel: string;
  children: ReactNode;
  /** Kept for call-site compatibility: the bar renders on every platform. */
  isDesktop?: boolean;
  /** Extra classes for the bar, for example the macOS window-controls inset when the sidebar is hidden. */
  barClassName?: string;
  sectionLabel: string;
  /** Align the bar title after a 224px sub-navigation column. */
  alignSubNav?: boolean;
  /** Omit the root section title from the window bar when the page body renders the sole h1 title (DESIGN.md:647). */
  hideRootTitle?: boolean;
  /** Show the root section title in the window bar as a non-heading span when the page body renders the sole h1. */
  rootTitleAsSpan?: boolean;
  onBackToWorkspace?: () => void;
}) {
  const [items, setItems] = useState<readonly SettingsBreadcrumbItem[]>([]);
  const { intl } = useOrvletIntl();
  const backLabel = intl.formatMessage({ id: "workspace.backToWorkspace" });
  const showTitle = items.length >= 2 || !hideRootTitle;

  return (
    <SettingsBreadcrumbProvider onItemsChange={setItems} sectionLabel={sectionLabel}>
      <div className="flex min-h-0 flex-1 flex-col">
        <WindowBar
          className={barClassName}
          testId="window-bar"
          showLeadingDivider={Boolean(onBackToWorkspace) && showTitle}
          leading={
            onBackToWorkspace ? (
              <ControlHintTooltip title={backLabel} side="bottom" align="start">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={backLabel}
                  className="gap-1.5 text-ui-sm text-foreground-subtle hover:text-foreground [app-region:no-drag]"
                  onClick={onBackToWorkspace}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                  <span>{backLabel}</span>
                </Button>
              </ControlHintTooltip>
            ) : undefined
          }
          title={
            items.length >= 2 ? (
              <SettingsHeaderBreadcrumb ariaLabel={ariaLabel} items={items} />
            ) : showTitle ? (
              rootTitleAsSpan ? (
                <span className="truncate text-ui-base font-medium leading-none text-foreground">
                  {sectionLabel}
                </span>
              ) : (
                <h1 className="truncate text-ui-base font-medium leading-none text-foreground">
                  {sectionLabel}
                </h1>
              )
            ) : undefined
          }
          actions={<WorkspaceHelpMenuButton className="relative z-50 [app-region:no-drag]" showLabel />}
        />
        {children}
      </div>
    </SettingsBreadcrumbProvider>
  );
}
