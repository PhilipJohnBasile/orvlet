/* oxlint-disable eslint(max-lines) -- side bar Tab trigger Concentrate maintenance of drawing, up-to-down menu and various icons; this time only add Browser Residency test properties, not interact with the line number dispersion. */
import { useEffect, useRef, type CSSProperties } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ActivityIcon,
  BotIcon,
  Building2Icon,
  InfoIcon,
  BotMessageSquareIcon,
  BugIcon,
  BugPlayIcon,
  FileTextIcon,
  NotebookPenIcon,
  SearchIcon,
  FileCode2Icon,
  FileDiffIcon,
  MapIcon,
  MessageSquareTextIcon,
  ListTreeIcon,
  NotepadTextIcon,
  PackageIcon,
  PaletteIcon,
  SmartphoneIcon,
  SquareTerminalIcon,
  TerminalIcon,
  WaypointsIcon,
  Workflow as WorkflowIcon,
  XIcon,
  MessagesSquareIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useIsFileDraftDirty } from "@/lib/fileEditor.js";
import type { SidePaneRegion } from "@/lib/sidePaneGroupTree.js";
import { ArtifactTabIcon, getArtifactTabTitle } from "@/artifacts/artifactTabPresentation.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { TabsTrigger } from "@/components/ui/tabs.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import type { OrvletPaneView } from "@orvlet/services";
import type { WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";
import { Button } from "@/components/ui/button.js";
import { BrowserUseTabIcon } from "@/app-shell/BrowserUseTabIcon.js";
import { BrowserTabFavicon } from "@/app-shell/BrowserTabFavicon.js";
import { SidePaneTabTitleTooltip } from "@/app-shell/SidePaneTabTitleTooltip.js";
import { herdStatusLabel } from "@/herd/herdStatusText.js";
import { arrangementUnavailableReason, type ArrangementCommand } from "@/lib/sidePaneKeyboard.js";
import { TerminalAgentIcon } from "@/terminal/terminalAgentIcon.js";
import { FileTabReviewFlag } from "@/review/ReviewFlagContext.js";
import { closeSidePaneTabKeepingFocus } from "@/app-shell/sidePaneTabCloseFocus.js";

// tab Presumed by 156px The same range; when space is not sufficient, the same range grow/shrink The average parameter decreases 60px,
// Then flow out by the external rotating container, to avoid the title length changes each tab The width.
// When the title has no independent limit, the long web page title will continue to support width tab; The Lord tab With the drawing floating layer, the headline is only drawn to the headline, avoiding stopping the icons, logos and closing buttons.
export function SortableSidePaneTabTrigger({
  tab,
  title,
  closeTabLabel,
  closeTabMenuLabel,
  closeOtherTabsLabel,
  closeAllTabsLabel,
  diffBadgeLabel,
  isActive,
  onActivateTab,
  onCloseTab,
  onCloseOtherTabs,
  onKeepTab,
  moveDisabledReason,
  onCloseAllTabs,
  canCloseOtherTabs,
  agent = null,
  closeTabsToTheRightLabel,
  onCloseTabsToTheRight,
  moveLabel,
  onMove,
  moveDisabled = false,
  moveTargets,
  onMoveTo,
  popOutLabel,
  onPopOut,
  onReloadBrowserTab,
  onDuplicateBrowserTab,
}: {
  onReloadBrowserTab?: (tabId: string) => void;
  onDuplicateBrowserTab?: (tabId: string) => void;
  tab: WorkspaceSidePaneTab;
  title: string;
  closeTabLabel: string;
  closeTabMenuLabel: string;
  closeOtherTabsLabel: string;
  closeAllTabsLabel: string;
  diffBadgeLabel: string;
  isActive: boolean;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  /** Keeps a preview tab (double click, edit, or clicking the active preview). */
  onKeepTab?: (tabId: string) => void;
  /** Alt+Shift+Arrow: moves the focused tab one place; the group reports why it cannot. */
  /** Shown beside a disabled "move" item. */
  moveDisabledReason?: string;
  onCloseAllTabs: () => void;
  canCloseOtherTabs: boolean;
  /** The Local Host's detected agent for this terminal tab (specs/herd.md). */
  agent?: OrvletPaneView | null;
  /** specs/review-and-diff.md: closes the tabs after this one; omitted when nothing is to its right. */
  closeTabsToTheRightLabel?: string;
  onCloseTabsToTheRight?: (tabId: string) => void;
  /** specs/side-pane-layout.md: "Move to top" / "Move to bottom" for this tab's region. */
  moveLabel?: string;
  onMove?: (tabId: string) => void;
  moveDisabled?: boolean;
  /** Explicit groups: one "Move to group N" item per other group (specs/side-pane-layout.md). */
  moveTargets?: readonly { region: SidePaneRegion; label: string }[];
  onMoveTo?: (tabId: string, region: SidePaneRegion) => void;
  /** Specs/side-pane-popout-v153-row-1390.md: detach a DOM-backed tab into a native window. */
  popOutLabel?: string;
  onPopOut?: (tabId: string) => void;
}) {
  const domIds = sidePaneTabDomIds(tab.id);
  const wasDraggingRef = useRef(false);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
  });
  const normalizedTransform = transform
    ? {
        ...transform,
        // The horizontal tabs It is a fixed height control part, when draging only the level is allowed to move.
        // dnd-kit will carry scale Information: Here is the return 1, avoid tab It is temporarily compressed or stretched.
        scaleX: 1,
        scaleY: 1,
      }
    : null;
  const style: CSSProperties = {
    transform: CSS.Transform.toString(normalizedTransform),
    transition,
    zIndex: isDragging ? 10 : undefined,
    opacity: isDragging ? 0.85 : 1,
  };

  if (isDragging) {
    wasDraggingRef.current = true;
  }
  const isPreviewTab = tab.type === "code-viewer" && tab.preview === true;
  const previewDirty = useIsFileDraftDirty(
    tab.type === "code-viewer" && tab.source.type === "file" && tab.source.path
      ? `${tab.workspaceKey}\u0000${tab.source.path}`
      : null,
  );
  useEffect(() => {
    if (isPreviewTab && previewDirty) onKeepTab?.(tab.id);
  }, [isPreviewTab, previewDirty, onKeepTab, tab.id]);

  const tabTrigger = (
    <TabsTrigger value={tab.id} asChild>
      <div
        data-side-pane-tab-id={tab.id}
        // Explicit ids pair the tab and its panel across both side pane regions.
        id={domIds.tab}
        aria-controls={domIds.panel}
        data-browser-tab-residency={"residency" in tab ? tab.residency : undefined}
        data-active={isActive ? "" : undefined}
        data-side-pane-tab-preview={isPreviewTab ? "" : undefined}
        data-state={isActive ? "active" : "inactive"}
        {...attributes}
        {...listeners}
        // useSortable sets role="button" and a "sortable" role description, which would override the
        // tab role Radix gives this trigger and leave the tab list without tabs.
        role="tab"
        aria-roledescription={undefined}
        // Deletable tabs (WAI-ARIA tabs pattern): Delete closes the focused tab; the close button
        // beside the tab is for the pointer, the context menu (Shift+F10) also offers Close.
        aria-keyshortcuts="Delete"
        aria-label={isPreviewTab ? `${title} (Preview tab)` : undefined}
        onKeyDown={(event) => {
          if (event.key === "Delete" && !event.altKey && !event.metaKey && !event.ctrlKey) {
            event.preventDefault();
            event.stopPropagation();
            // Focus moves to the neighbouring tab or the composer, never to the removed page.
            closeSidePaneTabKeepingFocus(event.currentTarget, tab.id, () => onCloseTab(tab.id));
            return;
          }
          listeners?.onKeyDown?.(event);
        }}
        onPointerDown={(event) => {
          listeners?.onPointerDown?.(event);
          // TabsTrigger asChild keeps the Radix tab state on a div; a pointer press must not move
          // focus or start text selection before dnd-kit decides whether it is a drag.
          event.preventDefault();
        }}
        onClick={(event) => {
          // The browser may be sent simultaneously middle-click of click/auxclick; first in click The stop stage,
          // Avoid closing before inactive tab to activate.
          if (event.button === 1) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }

          if (wasDraggingRef.current) {
            wasDraggingRef.current = false;
            event.preventDefault();
            return;
          }

          // Clicking the already-active preview keeps it as a normal tab.
          if (isPreviewTab && isActive) onKeepTab?.(tab.id);
          onActivateTab(tab.id);
        }}
        onDoubleClick={() => {
          if (isPreviewTab) onKeepTab?.(tab.id);
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;

          // Side Pane tab Before only the left key activate and clearly close the button, middle-click will trigger
          // The browser runs automatically, and some browsers will start it first tab activate. unified in auxclick The stage
          // Cancel default behavior and close the goal tab, Keep the original active tab not changed.
          event.preventDefault();
          event.stopPropagation();
          onCloseTab(tab.id);
        }}
        className={cn(
          "relative inline-flex w-full items-center gap-1",
          "!h-7 justify-start overflow-hidden rounded-md border px-1.5 pr-1 text-ui-sm font-medium whitespace-nowrap transition-colors",
          "!border-transparent !bg-transparent text-foreground-subtle !rounded-md",
          "hover:text-foreground",
          !isActive && "group-hover:!bg-hover",
          // TabsTrigger asChild passed by ContextMenuTrigger; after wrapping in an extra layer, Radix's active state will not reliably reach the actual tab div.
          // It is controlled here isActive synchronized data-active / data-state, guaranteed Tailwind of active variant can be destroyed.
          "data-active:!border-input-border data-active:!bg-card data-active:text-foreground data-active:shadow-xs dark:data-active:!border-border-hover dark:data-active:!bg-card-selected dark:data-active:shadow-none",
          "cursor-default",
          isPreviewTab && "italic",
          isDragging && "cursor-grabbing shadow-md",
        )}
      >
        <SidePaneTabItemContent
          tab={tab}
          title={title}
          diffBadgeLabel={diffBadgeLabel}
          closeVisible={isActive}
          revealCloseOnHover
          agent={agent}
        />
      </div>
    </TabsTrigger>
  );

  // The close button is the tab's sibling, not its child: a button inside a tab is a nested
  // interactive control, and a tab list may only own tabs, so the button is hidden from assistive
  // technology and out of the tab order (Delete and the context menu close for them).
  const closeButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      tabIndex={-1}
      aria-hidden="true"
      title={closeTabLabel}
      data-side-pane-tab-close={tab.id}
      className={cn(
        "absolute right-0.5 top-1/2 size-6 -translate-y-1/2 rounded-md",
        isActive
          ? "pointer-events-none opacity-0 @[130px]/side-tab:pointer-events-auto @[130px]/side-tab:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
          : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
      )}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCloseTab(tab.id);
      }}
    >
      <XIcon className="size-3" />
    </Button>
  );

  return (
    <div
      ref={setNodeRef}
      role="presentation"
      style={style}
      className={cn(
        "@container/side-tab group relative min-w-0 flex-1 shrink",
        isActive ? "min-w-[84px] max-w-48 basis-40" : "min-w-[68px] max-w-40 basis-36",
      )}
    >
      <ContextMenu>
        <SidePaneTabTitleTooltip isDragging={isDragging} title={isPreviewTab ? `${title} (Preview tab)` : title}>
          <ContextMenuTrigger asChild>{tabTrigger}</ContextMenuTrigger>
        </SidePaneTabTitleTooltip>
        <ContextMenuContent className="w-44">
          {tab.type === "browser" || tab.type === "browser-use" ? (
            <>
              {onReloadBrowserTab && (
                <ContextMenuItem onSelect={() => onReloadBrowserTab(tab.id)}>Reload tab</ContextMenuItem>
              )}
              {onDuplicateBrowserTab && (
                <ContextMenuItem onSelect={() => onDuplicateBrowserTab(tab.id)}>Duplicate tab</ContextMenuItem>
              )}
            </>
          ) : null}
          {isPreviewTab && onKeepTab ? (
            <>
              <ContextMenuItem data-testid="side-pane-keep-tab" onSelect={() => onKeepTab(tab.id)}>
                Keep open
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          ) : null}
          <ContextMenuItem onSelect={() => onCloseTab(tab.id)}>{closeTabMenuLabel}</ContextMenuItem>
          <ContextMenuItem
            disabled={!canCloseOtherTabs}
            title={canCloseOtherTabs ? undefined : arrangementUnavailableReason("closeOthers", { groupCount: 1, tabCount: 1 }) ?? undefined}
            onSelect={() => onCloseOtherTabs(tab.id)}
          >
            {closeOtherTabsLabel}
            {canCloseOtherTabs ? null : <DisabledReason command="closeOthers" />}
          </ContextMenuItem>
          {closeTabsToTheRightLabel ? (
            <ContextMenuItem
              disabled={!onCloseTabsToTheRight}
              data-testid="side-pane-close-tabs-to-the-right"
              title={onCloseTabsToTheRight ? undefined : arrangementUnavailableReason("closeToRight", { groupCount: 1, tabCount: 1, tabIndex: 0 }) ?? undefined}
              onSelect={() => onCloseTabsToTheRight?.(tab.id)}
            >
              {closeTabsToTheRightLabel}
              {onCloseTabsToTheRight ? null : <DisabledReason command="closeToRight" />}
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem onSelect={onCloseAllTabs}>{closeAllTabsLabel}</ContextMenuItem>
          {moveTargets?.length && onMoveTo ? (
            <>
              <ContextMenuSeparator />
              {moveTargets.map((target, index) => (
                <ContextMenuItem
                  key={target.region}
                  // The first target keeps the historical test id of the single move item.
                  data-testid={index === 0 ? "side-pane-move-tab" : `side-pane-move-tab-${target.region}`}
                  data-side-pane-move-target={target.region}
                  onSelect={() => onMoveTo(tab.id, target.region)}
                >
                  {target.label}
                </ContextMenuItem>
              ))}
            </>
          ) : moveLabel && onMove ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={moveDisabled}
                title={moveDisabled ? moveDisabledReason : undefined}
                data-testid="side-pane-move-tab"
                onSelect={() => onMove(tab.id)}
              >
                {moveLabel}
                {moveDisabled && moveDisabledReason ? (
                  <span className="block text-ui-sm text-foreground-subtle" data-unavailable-reason="">
                    {moveDisabledReason}
                  </span>
                ) : null}
              </ContextMenuItem>
            </>
          ) : null}
          {popOutLabel && onPopOut ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem data-testid="side-pane-pop-out" onSelect={() => onPopOut(tab.id)}>
                {popOutLabel}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
      {closeButton}
    </div>
  );
}

function toDomIdPart(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) >>> 0;
  }
  return `${value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48)}-${hash.toString(36)}`;
}

/** DOM ids of a side pane tab and its panel (stable per tab id, unique per window). */
export function sidePaneTabDomIds(tabId: string): { tab: string; panel: string } {
  const part = toDomIdPart(tabId);
  return { tab: `side-pane-tab-${part}`, panel: `side-pane-panel-${part}` };
}

export function SidePaneTabDragOverlay({
  tab,
  title,
  diffBadgeLabel,
}: {
  tab: WorkspaceSidePaneTab;
  title: string;
  diffBadgeLabel: string;
}) {
  return (
    <div
      className={cn(
        "inline-flex !h-7 w-39 min-w-15 max-w-39 items-center justify-start gap-1.5 whitespace-nowrap rounded-lg border border-transparent bg-selected px-1.5 pr-1 text-ui-base font-medium text-foreground shadow-md",
        "cursor-grabbing",
      )}
    >
      <SidePaneTabItemContent tab={tab} title={title} diffBadgeLabel={diffBadgeLabel} />
    </div>
  );
}

function SidePaneTabItemContent({
  tab,
  title,
  diffBadgeLabel,
  closeVisible = false,
  revealCloseOnHover = false,
  agent = null,
}: {
  tab: WorkspaceSidePaneTab;
  title: string;
  diffBadgeLabel: string;
  closeVisible?: boolean;
  revealCloseOnHover?: boolean;
  agent?: OrvletPaneView | null;
}) {
  return (
    <span
      data-side-pane-tab-content=""
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1 whitespace-nowrap",
        closeVisible && "@[130px]/side-tab:pr-6",
        revealCloseOnHover && "group-hover:pr-6 group-focus-within:pr-6",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <SidePaneTabIcon tab={tab} />
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap">
        <span
          data-side-pane-tab-title=""
          className={cn(
            "min-w-0 truncate whitespace-nowrap",
            tab.type === "code-viewer" && "font-mono",
          )}
        >
          {title}
        </span>
        {tab.type === "code-viewer" && tab.source.type === "file" && tab.workspaceKey ? (
          <CodeViewerDraftDot draftKey={`${tab.workspaceKey}\u0000${tab.source.path}`} />
        ) : null}
        {tab.type === "code-viewer" && tab.source.type === "file" && tab.source.path ? (
          <FileTabReviewFlag
            path={tab.source.path}
            workspacePath={tab.source.workspacePath ?? ""}
            {...(tab.source.workspaceIdentity ? { workspaceIdentity: tab.source.workspaceIdentity } : {})}
            {...(tab.source.workspaceRemoteSessionId ? { remoteSessionId: tab.source.workspaceRemoteSessionId } : {})}
          />
        ) : null}
        {isDiffPreviewTab(tab) ? (
          <span className="ml-0.5 shrink-0 rounded-md border border-border bg-card px-1 py-0 text-ui-xs leading-3 text-foreground-subtle">
            {diffBadgeLabel}
          </span>
        ) : null}
      </span>
      {tab.type === "terminal" && agent?.agent ? <TerminalAgentIcon agent={agent.agent} /> : null}
      {tab.type === "terminal" && agent ? (
        <span
          className="shrink-0 rounded-md px-1 text-ui-sm text-foreground-subtle"
          data-testid="side-pane-tab-agent-status"
          title={`${agent.agent}: ${herdStatusLabel(agent.status)}`}
        >
          {herdStatusLabel(agent.status)}
        </span>
      ) : null}
    </span>
  );
}

/** Unsaved changes in the editor of this file (specs/file-editor.md). */
function CodeViewerDraftDot({ draftKey }: { draftKey: string }) {
  const dirty = useIsFileDraftDirty(draftKey);
  return dirty ? (
    <span
      className="ml-0.5 size-1.5 shrink-0 rounded-full bg-foreground-subtle"
      role="img"
      aria-label="Unsaved changes"
      data-testid="side-pane-tab-unsaved"
    />
  ) : null;
}

function isDiffPreviewTab(tab: WorkspaceSidePaneTab): boolean {
  return (
    tab.type === "code-viewer" &&
    (tab.source.type === "patch" || tab.source.type === "multi-file-diff")
  );
}

export function SidePaneTabIcon({ tab }: { tab: WorkspaceSidePaneTab }) {
  // plan-detail tab by switch-mode (ExitPlanMode)Tool call card open, source card open
  // using NotepadTextIcon; tab It must be consistent with the source, to avoid clicking the icon jumping ListChecksIcon:
  // It will be with the status panel Todo section The symbol, in terms of language, is also preferred todo Not a program documentation.
  if (tab.type === "plan-detail") {
    return <NotepadTextIcon className="size-3.5" />;
  }
  // The same agreement: Source card ( CreateWorkflow)using lucide Workflow, tab must be consistent with it.
  if (tab.type === "workflow-run") {
    return <WorkflowIcon className="size-3.5" />;
  }
  // run Catalogue and individual run The details must be separated (one page list) vs One time, so borrow subagent directory
  // the same directory icon — two directory pages tab it is the same in
  // the article, and it is their common point.
  if (tab.type === "workflow-directory") {
    return <ListTreeIcon className="size-3.5" />;
  }
  // Actor transcript tabs represent an individual subagent conversation record.
  if (tab.type === "workflow-actor-session") {
    return <BotMessageSquareIcon className="size-3.5" />;
  }
  // The script transcript The same font (terminal) with the script pill: source and tab Unfortunately, it does not jump to change.
  if (tab.type === "workflow-workspace") {
    return <TerminalIcon className="size-3.5" />;
  }
  // Products tab The symbol**by kind Changed**It is wrong: tab The icon on the section should be stable before opening ( tab Recovery from memory
  // The metadata has not yet been read back, so a fixed "delivery" icon is used; the kind difference is left to the tab header and card.
  if (tab.type === "workflow-artifact") {
    return <PackageIcon className="size-3.5" />;
  }
  if (tab.type === "selection-side-chat") {
    return <MessageSquareTextIcon className="size-3.5" />;
  }
  if (tab.type === "subagent-session") {
    return <BotIcon className="size-3.5" />;
  }

  if (tab.type === "subagent-directory") {
    return <ListTreeIcon className="size-3.5" />;
  }

  if (tab.type === "browser") {
    return <BrowserTabFavicon faviconUrl={tab.faviconUrl} />;
  }

  if (tab.type === "git") {
    return <FileDiffIcon className="size-3.5" />;
  }

  if (tab.type === "work-chat") {
    return <MessagesSquareIcon className="size-3.5" />;
  }

  if (tab.type === "treemapping") {
    return <MapIcon className="size-3.5" />;
  }

  if (tab.type === "whiteboard") {
    return <PaletteIcon className="size-3.5" />;
  }

  if (tab.type === "model-trajectory") {
    return <WaypointsIcon className="size-3.5" />;
  }

  if (tab.type === "developer-tools") {
    return <BugIcon className="size-3.5" />;
  }

  if (tab.type === "run-debug") {
    return <BugPlayIcon className="size-3.5" />;
  }

  if (tab.type === "find-in-files") {
    return <SearchIcon className="size-3.5" />;
  }

  if (tab.type === "specs") {
    return <FileTextIcon className="size-3.5" />;
  }

  if (tab.type === "notes") {
    return <NotebookPenIcon className="size-3.5" />;
  }

  if (tab.type === "terminal" || tab.type === "bash-output") {
    return <SquareTerminalIcon className="size-3.5" />;
  }

  if (tab.type === "background-tasks") {
    return <ActivityIcon className="size-3.5" />;
  }

  if (tab.type === "agent-office") {
    return <Building2Icon className="size-3.5" />;
  }

  if (tab.type === "session-info") {
    return <InfoIcon className="size-3.5" />;
  }

  if (tab.type === "device-screen") {
    return <SmartphoneIcon className="size-3.5" />;
  }

  // same getSidePaneTabTitle — browser-use tab none source, if not, it will be stopped fallthrough
  // to the bottom `tab.source.type` read undefined.type to collapse.
  // agent After navigation <webview> favicon Replacement of the event faviconUrl, and human browser tab to show true symbols in consistency;
  // The lack of ( about:blank/Not received) Return to Earth Symbol.
  if (tab.type === "browser-use") {
    return <BrowserUseTabIcon tab={tab} />;
  }

  if (tab.type === "artifact") {
    return <ArtifactTabIcon tab={tab} />;
  }

  if (tab.source.type === "patch") {
    const fileDisplayTarget = getPatchFileDisplayTarget(tab.source);
    if (fileDisplayTarget) {
      const descriptor = resolveFileDisplayDescriptor(fileDisplayTarget);
      return <FileDisplayIcon src={descriptor.fileIconSrc} size={14} className="shrink-0 dark:brightness-125 dark:saturate-110" />;
    }

    return <FileDiffIcon className="size-3.5" />;
  }

  if (tab.source.type === "multi-file-diff") {
    if (tab.source.path) {
      const descriptor = resolveFileDisplayDescriptor(tab.source.path);
      return <FileDisplayIcon src={descriptor.fileIconSrc} size={14} className="shrink-0 dark:brightness-125 dark:saturate-110" />;
    }

    return <FileDiffIcon className="size-3.5" />;
  }

  if (tab.source.path) {
    const descriptor = resolveFileDisplayDescriptor(tab.source.path);
    return <FileDisplayIcon src={descriptor.fileIconSrc} size={14} className="shrink-0" />;
  }

  return <FileCode2Icon className="size-3.5" />;
}

function isUsablePatchFileTarget(target: string | null | undefined): target is string {
  const trimmedTarget = target?.trim();
  return Boolean(trimmedTarget && trimmedTarget !== "/dev/null");
}

function unquoteDiffPath(path: string): string {
  const trimmedPath = path.trim();
  if (trimmedPath.length >= 2 && trimmedPath.startsWith('"') && trimmedPath.endsWith('"')) {
    return trimmedPath.slice(1, -1);
  }

  return trimmedPath;
}

function stripDiffPathPrefix(path: string): string {
  const unquotedPath = unquoteDiffPath(path);
  if (unquotedPath.startsWith("a/") || unquotedPath.startsWith("b/")) {
    return unquotedPath.slice(2);
  }

  return unquotedPath;
}

function parseDiffHeaderPath(headerValue: string): string | null {
  const trimmedValue = headerValue.trim();
  if (!trimmedValue) {
    return null;
  }

  if (trimmedValue.startsWith('"')) {
    const quotedPathMatch = trimmedValue.match(/^"((?:\\.|[^"\\])+)"/);
    return quotedPathMatch?.[1] ? stripDiffPathPrefix(quotedPathMatch[1]) : null;
  }

  const pathWithoutTimestamp = trimmedValue.split("\t", 1)[0]?.trim();
  return pathWithoutTimestamp ? stripDiffPathPrefix(pathWithoutTimestamp) : null;
}

function parseDiffGitLinePath(line: string): string | null {
  const gitPathMatch = line.match(
    /^diff --git (?:"((?:\\.|[^"\\])*)"|(\S+)) (?:"((?:\\.|[^"\\])*)"|(\S+))$/,
  );
  const nextPath = gitPathMatch?.[3] ?? gitPathMatch?.[4];
  const previousPath = gitPathMatch?.[1] ?? gitPathMatch?.[2];
  const normalizedNextPath = nextPath ? stripDiffPathPrefix(nextPath) : null;
  if (isUsablePatchFileTarget(normalizedNextPath)) {
    return normalizedNextPath;
  }

  const normalizedPreviousPath = previousPath ? stripDiffPathPrefix(previousPath) : null;
  return isUsablePatchFileTarget(normalizedPreviousPath) ? normalizedPreviousPath : null;
}

function getPatchHeaderFileDisplayTarget(patch: string): string | null {
  for (const line of patch.split(/\r?\n/)) {
    const diffGitTarget = parseDiffGitLinePath(line);
    if (diffGitTarget) {
      return diffGitTarget;
    }

    if (line.startsWith("+++ ")) {
      const nextFileTarget = parseDiffHeaderPath(line.slice(4));
      if (isUsablePatchFileTarget(nextFileTarget)) {
        // Some patch diff sources omit the file path in metadata.
        // Extract the filename from unified diff headers to resolve file type icons.
        return nextFileTarget;
      }
    }
  }

  for (const line of patch.split(/\r?\n/)) {
    if (!line.startsWith("--- ")) {
      continue;
    }

    const previousFileTarget = parseDiffHeaderPath(line.slice(4));
    if (isUsablePatchFileTarget(previousFileTarget)) {
      return previousFileTarget;
    }
  }

  return null;
}

function getPatchFileDisplayTarget(source: {
  path?: string;
  title: string;
  patch: string;
}): string | null {
  if (isUsablePatchFileTarget(source.path)) {
    return source.path;
  }

  const patchHeaderTarget = getPatchHeaderFileDisplayTarget(source.patch);
  if (patchHeaderTarget) {
    return patchHeaderTarget;
  }

  // Added/Delete the file diff Sometimes they take source.path Transmitted /dev/null.
  // /dev/null Not a business file name, directly used for icon identification will be fixed down to document; Return only when the route is invalid title.
  return isUsablePatchFileTarget(source.title) ? source.title : null;
}

export function getSidePaneTabTitle(
  tab: WorkspaceSidePaneTab,
  formatMessage: (descriptor: { id: string }, values?: Record<string, string>) => string,
): string {
  if (tab.type === "plan-detail") {
    return formatMessage({ id: "planTool.panel.planTab" });
  }
  // The name of the display is the bottom of the box that is frozen when the card is opened; run Identity is always runId (tab id and the line).
  if (tab.type === "workflow-run") {
    return tab.workflowName?.trim() || formatMessage({ id: "sidePane.workflowRun" });
  }
  if (tab.type === "workflow-directory") {
    return formatMessage({ id: "sidePane.workflowDirectory" });
  }
  // Include ordinal in title to distinguish concurrent instances of the same subagent (e.g. "reviewer #1").
  if (tab.type === "workflow-actor-session") {
    const name = tab.actorName?.trim() || formatMessage({ id: "sidePane.workflowActor" });
    return `${name} #${tab.ordinal}`;
  }
  // Tab title shows workflow run name for workspace transcript tabs.
  if (tab.type === "workflow-workspace") {
    return tab.workflowName?.trim() || formatMessage({ id: "sidePane.workflowScript" });
  }
  // The display name is the bottom of the coat when opened; the product identity is always (runId, artifactId)(tab id The two parts of Rina).
  if (tab.type === "workflow-artifact") {
    return (
      tab.title?.trim() || tab.artifactId || formatMessage({ id: "sidePane.workflowArtifact" })
    );
  }
  if (tab.type === "selection-side-chat") {
    return `${formatMessage({ id: "sidePane.selectionChat" })} ${tab.ordinal}`;
  }
  if (tab.type === "subagent-session") {
    return tab.title?.trim() || formatMessage({ id: "sidePane.subagent" });
  }

  if (tab.type === "subagent-directory") {
    return formatMessage({ id: "sidePane.subagentDirectory" });
  }

  if (tab.type === "browser") {
    const pageTitle = tab.title?.trim();
    return pageTitle || formatMessage({ id: "browser.title" });
  }

  if (tab.type === "git") {
    return formatMessage({ id: "sidePane.review" });
  }

  if (tab.type === "work-chat") {
    return formatMessage({ id: "sidePane.workChat" });
  }

  if (tab.type === "treemapping") {
    return formatMessage({ id: "treemapping.title" });
  }

  if (tab.type === "whiteboard") {
    return tab.title || formatMessage({ id: "whiteboard.title" });
  }

  if (tab.type === "model-trajectory") {
    return tab.title?.trim() || formatMessage({ id: "modelTrajectory.title" });
  }

  if (tab.type === "developer-tools") {
    return formatMessage({ id: "developerTools.title" });
  }

  if (tab.type === "run-debug") {
    return formatMessage({ id: "sidePane.runDebug" });
  }

  if (tab.type === "find-in-files") {
    return formatMessage({ id: "sidePane.findInFiles" });
  }

  if (tab.type === "specs") {
    return formatMessage({ id: "sidePane.specs" });
  }

  if (tab.type === "notes") {
    return formatMessage({ id: "sidePane.notes" });
  }

  if (tab.type === "terminal" || tab.type === "bash-output") {
    return tab.title || formatMessage({ id: "terminal.title" });
  }

  if (tab.type === "background-tasks") {
    return formatMessage({ id: "sidePane.backgroundTasks" });
  }

  if (tab.type === "agent-office") {
    return formatMessage({ id: "sidePane.agentOffice" });
  }

  if (tab.type === "session-info") {
    return formatMessage({ id: "sidePane.sessionInfo" });
  }

  if (tab.type === "device-screen") {
    return tab.deviceName?.trim() || formatMessage({ id: "sidePane.deviceScreen" });
  }

  // browser-use tab Not in this section before, will fallthrough at the bottom `tab.source.title`,
  // while browser-use tab none source field → read undefined.title to provoke React The collapse (the whole workspace The tree is hanging.
  // The title of the page ( agent After navigation getState Lack of recovery browser.title The document.
  if (tab.type === "browser-use") {
    return tab.title?.trim() || formatMessage({ id: "browser.title" });
  }

  if (tab.type === "artifact") return getArtifactTabTitle(tab);

  return tab.source.title || formatMessage({ id: "codeViewer.title" });
}

/** The reason a disabled arrangement command is unavailable, shown under its label. */
function DisabledReason({ command }: { command: ArrangementCommand }) {
  const reason = arrangementUnavailableReason(command, {
    groupCount: 1,
    tabCount: 1,
    tabIndex: 0,
  });
  return reason ? (
    <span className="block text-ui-sm text-foreground-subtle" data-unavailable-reason="">
      {reason}
    </span>
  ) : null;
}
