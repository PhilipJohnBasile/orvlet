import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { createHelpMenuActionHandlers } from "@/lib/helpMenuActions.js";
import {
  DesktopCommandIds,
  TID_WORKSPACE_HELP_MENU_RESOURCE_MANAGER,
  TID_WORKSPACE_HELP_MENU_TRIGGER,
} from "@orvlet/shared";
import {
  ActivityIcon,
  BookOpenIcon,
  CircleHelpIcon,
  DownloadIcon,
  InfoIcon,
  MessageSquareIcon,
} from "lucide-react";

/** The Help entries, shared by the Help button's menu and the header's narrow More menu. */
export function WorkspaceHelpMenuItems({ isDesktop = false }: { isDesktop?: boolean }) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const helpMenuActions = createHelpMenuActionHandlers({ platform, intl });
  const handleOpenResourceManager = () => {
    void platform.executeDesktopCommand(DesktopCommandIds.OpenResourceManager);
  };
  const handleShowAbout = () => {
    void platform.executeDesktopCommand(DesktopCommandIds.ShowAbout);
  };
  return (
    <>
      <DropdownMenuLabel className="pt-1">Support &amp; docs</DropdownMenuLabel>
      <DropdownMenuItem onSelect={helpMenuActions.openProductDocs} className="items-start gap-2.5 py-2">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
          <BookOpenIcon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-foreground">
            {intl.formatMessage({ id: "workspaceHeader.help.docs" })}
          </span>
          <span className="text-ui-xs leading-snug text-foreground-subtle">
            Guides, keyboard shortcuts, and workflow docs.
          </span>
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={helpMenuActions.openIssueReport} className="items-start gap-2.5 py-2">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
          <MessageSquareIcon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-foreground">
            {intl.formatMessage({ id: "workspaceHeader.help.issueReport" })}
          </span>
          <span className="text-ui-xs leading-snug text-foreground-subtle">
            Share feedback or file a bug report.
          </span>
        </span>
      </DropdownMenuItem>
      {/* Desktop-only entries; the Web has no window to act on. */}
      {isDesktop ? (
        <>
          <DropdownMenuItem onSelect={helpMenuActions.exportLogs} className="items-start gap-2.5 py-2">
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
              <DownloadIcon className="size-4" />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-foreground">
                {intl.formatMessage({ id: "titleBar.menu.help.exportLogs" })}
              </span>
              <span className="text-ui-xs leading-snug text-foreground-subtle">
                Save local diagnostics bundle for troubleshooting.
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="pt-0.5">System</DropdownMenuLabel>
          <DropdownMenuItem
            data-testid={TID_WORKSPACE_HELP_MENU_RESOURCE_MANAGER}
            onSelect={handleOpenResourceManager}
            className="items-center gap-2.5"
          >
            <ActivityIcon className="size-4" />
            <span>{intl.formatMessage({ id: "titleBar.menu.help.resourceManager" })}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleShowAbout} className="items-center gap-2.5">
            <InfoIcon className="size-4" />
            <span>{intl.formatMessage({ id: "titleBar.menu.help.about" })}</span>
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

/** Help as a labeled sub-menu of the narrow header's More menu (DESIGN.md "Shell and pages"). */
export function WorkspaceHelpSubMenu({ isDesktop = false }: { isDesktop?: boolean }) {
  const { intl } = useOrvletIntl();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid="workspace-header-more-help">
        <CircleHelpIcon className="size-4" aria-hidden="true" />
        {intl.formatMessage({ id: "workspaceHeader.help.menu" })}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-72">
        <WorkspaceHelpMenuItems isDesktop={isDesktop} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function WorkspaceHelpMenuButton({
  className,
  isDesktop = false,
  showLabel = false,
}: {
  className?: string;
  /**
   * Injected by the host rather than sniffed inside the component: the Web implementation of IPlatformService
   * makes executeDesktopCommand a no-op, so giving it a Web-side "resource manager" entry appears pointless.
   */
  isDesktop?: boolean;
  /** Render the visible label even where no workspace-header container query exists (Settings). */
  showLabel?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const helpMenuLabel = intl.formatMessage({ id: "workspaceHeader.help.menu" });
  return (
    <DropdownMenu>
      <ControlHintTooltip title={helpMenuLabel} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            // The Settings page places the help button entirely inside the Electron top drag area above.
            // It is truly triggered only by the external container's no-drag; it may still be blocked by the title drag area.
            className={cn(
              "h-7 gap-1.5 px-0 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag]",
              showLabel ? "w-auto px-2" : "w-7",
              className,
            )}
            aria-label={helpMenuLabel}
            data-testid={TID_WORKSPACE_HELP_MENU_TRIGGER}
          >
            <CircleHelpIcon className="size-4" />
            {/* Icon only in the header (phase 2c): the label stays in the tooltip, aria-label and menu. */}
            {showLabel ? (
              <span className="whitespace-nowrap text-ui-sm">{helpMenuLabel}</span>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="end" sideOffset={6} className="w-72">
        <WorkspaceHelpMenuItems isDesktop={isDesktop} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
