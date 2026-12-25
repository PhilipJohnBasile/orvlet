import { useLayoutEffect, useRef } from "react";
import { cn } from "@/components/lib/utils.js";
import { DESKTOP_TOP_OVERLAY_INSET_VAR } from "@/lib/windowControlsInset.js";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  MessageCirclePlus,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { DesktopTopOverlayActionButton } from "@/DesktopTopOverlayActionButton.js";
import { NotificationCenterButton } from "@/notification-center/NotificationCenterButton.js";
import { UserChromeIndicator } from "@/browser-use/UserChromeIndicator.js";
import { ChronicleIndicator } from "@/settings/ChronicleSettings.js";
import { DemonstrationIndicator } from "@/settings/DemonstrationRecorder.js";

interface DesktopTopOverlayProps {
  workspaceAbsPath: string;
  isMacDesktop?: boolean;
  isMacFullscreen?: boolean;
  isDesktop?: boolean;
  macWindowControlsLeftPaddingPx?: number;
  isSidebarVisible: boolean;
  toggleSidebarShortcutLabel: string;
  newTaskShortcutLabel: string;
  goBackShortcutLabel: string;
  goForwardShortcutLabel: string;
  canTaskNavBack: boolean;
  canTaskNavForward: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  showNewTaskButton?: boolean;
  onToggleSidebar: () => void;
  onCreateTask: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  hideTaskNavigationButtons?: boolean;
  newTaskDisabledReason?: string;
}

export function DesktopTopOverlay({
  workspaceAbsPath: _workspaceAbsPath,
  isMacDesktop,
  isMacFullscreen,
  isDesktop,
  macWindowControlsLeftPaddingPx,
  isSidebarVisible,
  toggleSidebarShortcutLabel,
  newTaskShortcutLabel,
  goBackShortcutLabel,
  goForwardShortcutLabel,
  canTaskNavBack,
  canTaskNavForward,
  canGoBack: _canGoBack,
  canGoForward: _canGoForward,
  showNewTaskButton,
  onToggleSidebar,
  onCreateTask,
  onGoBack,
  onGoForward,
  hideTaskNavigationButtons = false,
  newTaskDisabledReason,
}: DesktopTopOverlayProps) {
  const { intl } = useOrvletIntl();
  const SidebarToggleIcon = isSidebarVisible ? PanelLeftClose : PanelLeftOpen;
  const toggleSidebarTitle = intl.formatMessage({
    id: "workspaceSidebar.toggleSidebar",
  });
  const newTaskTitle = intl.formatMessage({ id: "sidebar.newTask" });
  const taskBackTitle = intl.formatMessage({ id: "taskNav.back" });
  const taskForwardTitle = intl.formatMessage({ id: "taskNav.forward" });
  const isNewTaskButtonVisible = showNewTaskButton ?? !isSidebarVisible;
  const overlayRootRef = useRef<HTMLDivElement | null>(null);
  const overlayRowRef = useRef<HTMLDivElement | null>(null);
  const newTaskSlotRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const rootEl = overlayRootRef.current;
    const rowEl = overlayRowRef.current;
    const shellEl = rootEl?.closest<HTMLElement>('[data-workspace-shell="true"]') ?? null;
    if (!rootEl || !rowEl || !shellEl) return;

    if (isSidebarVisible) {
      shellEl.style.removeProperty(DESKTOP_TOP_OVERLAY_INSET_VAR);
      return;
    }

    const syncInset = () => {
      const rowWidth = rowEl.getBoundingClientRect().width;
      if (!Number.isFinite(rowWidth) || rowWidth <= 0) return;
      const newTaskSlotWidth = newTaskSlotRef.current?.getBoundingClientRect().width ?? 0;
      const pendingNewTaskWidth = isNewTaskButtonVisible
        ? Math.max(0, 96 - (Number.isFinite(newTaskSlotWidth) ? newTaskSlotWidth : 0))
        : 0;
      const insetPx = Math.ceil(rowWidth + pendingNewTaskWidth) + 12;
      shellEl.style.setProperty(DESKTOP_TOP_OVERLAY_INSET_VAR, `${insetPx}px`);
    };

    syncInset();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        shellEl.style.removeProperty(DESKTOP_TOP_OVERLAY_INSET_VAR);
      };
    }

    const observer = new ResizeObserver(syncInset);
    observer.observe(rowEl);
    return () => {
      observer.disconnect();
      shellEl.style.removeProperty(DESKTOP_TOP_OVERLAY_INSET_VAR);
    };
  }, [
    isSidebarVisible,
    isNewTaskButtonVisible,
    isMacDesktop,
    isMacFullscreen,
    macWindowControlsLeftPaddingPx,
  ]);

  const macTopOverlayPaddingStyle =
    isMacDesktop && !isMacFullscreen && Number.isFinite(macWindowControlsLeftPaddingPx)
      ? { paddingLeft: `${Math.round(macWindowControlsLeftPaddingPx ?? 96)}px` }
      : undefined;
  const topOverlayWidthStyle = isSidebarVisible
    ? { width: "var(--workspace-sidebar-panel-width)" }
    : undefined;

  return (
    <div
      ref={overlayRootRef}
      style={topOverlayWidthStyle}
      className={cn(
        // Sit above [data-settings-host] (z-20) so sidebar toggle and nav buttons stay clickable when the sidebar collapses.
        "@container/topoverlayer pointer-events-none absolute h-10 flex left-0 top-0 z-30 w-fit",
      )}
    >
      <div
        ref={overlayRowRef}
        style={macTopOverlayPaddingStyle}
        className={cn(
          "flex h-10 items-center",
          isMacDesktop &&
            (isMacFullscreen ? (!isSidebarVisible ? "pl-5" : "pl-3") : undefined),
        )}
      >
        <div
          className={cn(
            // Exclude the whole control cluster from the shell's native drag backdrop.
            "pointer-events-auto flex items-center gap-1.5 shrink-0 [app-region:no-drag]",
          )}
        >
          {isMacDesktop && (
            <DesktopTopOverlayActionButton
              title={toggleSidebarTitle}
              shortcut={toggleSidebarShortcutLabel}
              ariaLabel={toggleSidebarTitle}
              onClick={onToggleSidebar}
            >
              <SidebarToggleIcon className="size-4" />
            </DesktopTopOverlayActionButton>
          )}

          {/* Remote control mobile end up left corner space limited, task advances/Backward here will be overlaped with the main operation.*/}
          {hideTaskNavigationButtons ? null : (
            <>
              <DesktopTopOverlayActionButton
                title={taskBackTitle}
                shortcut={goBackShortcutLabel}
                ariaLabel={taskBackTitle}
                testId="desktop-top-nav-back"
                disabled={!canTaskNavBack}
                disabledReason={intl.formatMessage({ id: "taskNav.noEarlierTask" })}
                onClick={onGoBack}
              >
                <ArrowLeftIcon className="size-4" />
              </DesktopTopOverlayActionButton>
              <DesktopTopOverlayActionButton
                title={taskForwardTitle}
                shortcut={goForwardShortcutLabel}
                ariaLabel={taskForwardTitle}
                testId="desktop-top-nav-forward"
                disabled={!canTaskNavForward}
                disabledReason={intl.formatMessage({ id: "taskNav.noLaterTask" })}
                onClick={onGoForward}
              >
                <ArrowRightIcon className="size-4" />
              </DesktopTopOverlayActionButton>
            </>
          )}

          {/* specs/notification-center.md: recent notifications of this window. */}
          {isDesktop ? <NotificationCenterButton /> : null}

          {/* specs/browser-use.md, "Your Chrome": shown while the agent can drive the user's Chrome. */}
          {isDesktop ? <UserChromeIndicator /> : null}

          {/* specs/chronicle-screen-memory.md: shown while screen memory records. */}
          {isDesktop ? <ChronicleIndicator /> : null}

          {/* specs/demonstration-skill-recorder.md: shown while a demonstration is recorded. */}
          {isDesktop ? <DemonstrationIndicator /> : null}

          <div
            ref={newTaskSlotRef}
            aria-hidden={!isNewTaskButtonVisible}
            // A collapsed button must not stay in the Tab order (an invisible focus stop).
            inert={!isNewTaskButtonVisible}
            className={cn(
              "inline-flex overflow-hidden transition-[opacity,max-width] duration-300 ease-out",
              isNewTaskButtonVisible ? "max-w-36 opacity-100" : "pointer-events-none max-w-0 opacity-0",
            )}
          >
            <DesktopTopOverlayActionButton
              title={newTaskDisabledReason ?? newTaskTitle}
              shortcut={newTaskShortcutLabel}
              ariaLabel={newTaskTitle}
              disabled={Boolean(newTaskDisabledReason)}
              buttonClassName="w-auto gap-1.5 px-2 text-ui-sm font-medium"
              onClick={onCreateTask}
            >
              <MessageCirclePlus className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="whitespace-nowrap">{newTaskTitle}</span>
            </DesktopTopOverlayActionButton>
          </div>
          {!isSidebarVisible && isNewTaskButtonVisible ? (
            <span aria-hidden="true" className="ml-0.5 h-3.5 w-px shrink-0 bg-border" />
          ) : null}
        </div>
      </div>
    </div>
  );
}
