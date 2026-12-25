import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeftIcon, ArrowUpRightIcon, BlocksIcon, Clock3Icon, Settings2Icon, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useWorkbenchInstalledTools } from "./useWorkbenchInstalledTools.js";
import { workbenchPluginMention, type WorkbenchInstalledTool, type WorkbenchToolSettingsTarget } from "./workbenchToolsLandingModel.js";
import { usePluginReferenceCatalog } from "@/hooks/usePluginReferenceCatalog.js";
import { useFilesFolder } from "@/hooks/useFilesFolder.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";

export interface WorkbenchToolAction {
  id: string;
  label: string;
  icon: LucideIcon;
  onOpen: () => void;
  disabledReason?: string;
  /** What the tool opens, in a few words: the tooltip after a disabled reason, and a muted second line when wide. */
  description?: string;
  /** Whether the tool's pane is currently open; rendered as a pressed card. */
  active?: boolean;
}

export interface WorkbenchLandingLink {
  id: string;
  label: string;
  detail?: string;
  onOpen: () => void;
}

const PREVIEW_AND_DEVICE_IDS = new Set([
  "preview",
  "browser",
  "browser-use",
  "browser-temporary",
  "device-screen",
  "developer-tools",
  "dev-tools",
]);

const CANVASES_AND_NOTES_IDS = new Set([
  "whiteboard",
  "design-canvas",
  "notes",
  "specs",
]);

const AGENTS_AND_SESSION_IDS = new Set([
  "debate-room",
  "work-chat",
  "selection-side-conversation",
  "agent-office",
  "subagents",
  "workflows",
  "background-tasks",
  "session-info",
  "model-trajectory",
  "trajectory",
]);

/** A tool card's tooltip: why it is disabled, else what it opens, else its name. */
export function workbenchToolCardTitle(action: Pick<WorkbenchToolAction, "label" | "disabledReason" | "description">): string {
  return action.disabledReason ?? action.description ?? action.label;
}

function groupWorkbenchSurfaceActions(actions: readonly WorkbenchToolAction[]): Array<{ label: string; items: WorkbenchToolAction[] }> {
  const project: WorkbenchToolAction[] = [];
  const preview: WorkbenchToolAction[] = [];
  const canvases: WorkbenchToolAction[] = [];
  const agents: WorkbenchToolAction[] = [];
  for (const action of actions) {
    if (PREVIEW_AND_DEVICE_IDS.has(action.id)) preview.push(action);
    else if (CANVASES_AND_NOTES_IDS.has(action.id)) canvases.push(action);
    else if (AGENTS_AND_SESSION_IDS.has(action.id)) agents.push(action);
    else project.push(action);
  }
  return [
    { label: "Project & code", items: project },
    { label: "Preview & devices", items: preview },
    { label: "Canvases & notes", items: canvases },
    { label: "Agents & session", items: agents },
  ].filter((group) => group.items.length > 0);
}

export function WorkbenchToolsLanding({
  workspacePath, workspaceIdentity, remoteSessionId, actions, recent, overview, suggestions,
  suggestionStatus, headerControls, onBack, onOpenToolSettings,
  sessionId = null, onSelectPlugin, onOpenFilesFolderFile,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Every tool as a direct card; there is no nested More menu (specs/editor-workspace.md). */
  actions: WorkbenchToolAction[];
  recent: WorkbenchLandingLink[];
  /** Session overview sections (specs/side-panel-overview.md); omitted when there is no task. */
  overview?: { title: string; items: WorkbenchLandingLink[]; more: number }[];
  suggestions: WorkbenchLandingLink[];
  suggestionStatus?: string;
  headerControls?: ReactNode;
  onBack?: () => void;
  onOpenToolSettings?: (target: WorkbenchToolSettingsTarget) => void;
  sessionId?: string | null;
  onSelectPlugin?: (mention: ComposerMentionPrefill) => void;
  /** Opens one file of the Files folder in this window (specs/files-folder.md, row 2517). */
  onOpenFilesFolderFile?: (path: string) => void;
}) {
  const installed = useWorkbenchInstalledTools(workspacePath, workspaceIdentity, remoteSessionId);
  const filesFolder = useFilesFolder();
  const platform = useOptionalPlatform();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (onBack) headingRef.current?.focus({ preventScroll: true }); }, [onBack]);
  const hasOverviewItems = Boolean(overview?.some((group) => group.items.length > 0));
  const hasFilesFolderItems = Boolean(filesFolder.listing && filesFolder.listing.files.length > 0);
  const showSuggestions = suggestions.length > 0 || Boolean(suggestionStatus);
  return (
    <div data-testid="workbench-tools-landing" className="flex h-full min-h-0 flex-col bg-background" onKeyDown={(event) => {
      if (event.key === "Escape" && !event.defaultPrevented && onBack) { event.preventDefault(); onBack(); }
    }}>
      {(onBack || headerControls) ? <div className="flex h-10 shrink-0 items-center justify-end gap-1 border-b border-border px-3">
        {onBack ? (
          <Button variant="ghost" size="sm" className="mr-auto -ml-1 text-ui-sm" onClick={onBack}><ArrowLeftIcon className="size-4" />Back to tabs</Button>
        ) : (
          <h2 id="workbench-tools-heading" ref={headingRef} tabIndex={-1} className="mr-auto text-ui-base font-medium text-foreground outline-none">Tools</h2>
        )}
        {headerControls}
      </div> : null}
      <div className="@container/tools min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 pb-4">
          <section aria-labelledby="workbench-tools-heading">
            {(onBack || !headerControls) ? (
              <h2 id="workbench-tools-heading" ref={headingRef} tabIndex={-1} className="mb-3 text-ui-lg font-semibold outline-none">Tools</h2>
            ) : null}
            <div className="space-y-4" data-testid="open-a-surface-list">
              {groupWorkbenchSurfaceActions(actions).map((group) => (
                <div key={group.label}>
                  <h3 className="mb-2 text-ui-sm font-medium text-foreground-subtle">{group.label}</h3>
                  <div className="grid grid-cols-1 gap-1.5 @min-[18rem]/tools:grid-cols-2">
                    {group.items.map(({ id, label, icon: Icon, onOpen, disabledReason, description, active }) => (
                      <Button
                        key={id}
                        type="button"
                        variant="ghost"
                        disabled={Boolean(disabledReason)}
                        title={workbenchToolCardTitle({ label, disabledReason, description })}
                        aria-pressed={active === undefined ? undefined : active}
                        data-side-pane-open-tab-item={id}
                        className={cn(
                          "h-auto min-h-8 min-w-0 justify-start gap-2 whitespace-normal rounded-lg border border-card-border bg-card px-2.5 py-1 text-left text-ui-base font-normal text-foreground hover:border-border-hover hover:bg-surface-hover",
                          active && "border-border-hover bg-selected font-medium text-foreground",
                        )}
                        onClick={onOpen}
                      >
                        <Icon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                        <span className="flex min-w-0 max-w-full flex-col">
                          <span className="max-w-full truncate">{label}</span>
                          {/* The second line is drawn from the attribute so the card's text stays its label;
                              the description reaches assistive technology through the title. */}
                          {description ? (
                            <span
                              aria-hidden="true"
                              data-tool-card-description={description}
                              className="hidden max-w-full truncate text-ui-sm font-normal text-foreground-subtle after:content-[attr(data-tool-card-description)] @min-[32rem]/tools:block"
                            />
                          ) : null}
                        </span>
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
          {hasOverviewItems && overview ? <section aria-label="Session overview" className="min-w-0 border-t border-border/60 pt-4" data-side-pane-overview="">
            <h3 className="mb-2 text-ui-sm font-medium text-foreground-subtle">Overview</h3>
            {overview.filter((group) => group.items.length > 0).map((group) => <div key={group.title} className="mb-2"><h4 className="mb-1 text-ui-sm font-medium text-foreground-subtle">{group.title}</h4>{group.items.map((item) => <LandingLink key={item.id} item={item} />)}{group.more > 0 ? <p className="text-ui-sm text-foreground-subtlest">and {group.more} more</p> : null}</div>)}
          </section> : null}
          {hasFilesFolderItems && filesFolder.listing ? <section aria-label="Files folder" className="min-w-0 border-t border-border/60 pt-4" data-testid="side-pane-files-folder">
            <div className="mb-2 flex flex-wrap items-center gap-1">
              <h3 className="mr-auto text-ui-sm font-medium text-foreground-subtle">Files folder</h3>
              <Button type="button" variant="outline" size="sm" className="text-ui-sm" data-testid="side-pane-files-folder-reveal" disabled={!filesFolder.listing} onClick={() => void filesFolder.reveal()}>
                Open folder
              </Button>
            </div>
            {filesFolder.listing.files.slice(0, 5).map((file) => (
              <LandingLink key={file.path} item={{
                id: file.path,
                label: file.relativePath,
                detail: new Date(file.modifiedMs).toLocaleString(),
                onOpen: () => {
                  if (onOpenFilesFolderFile) onOpenFilesFolderFile(file.path);
                  else void platform?.openExternalFile?.(file.path);
                },
              }} />
            ))}
            {filesFolder.listing.files.length > 5 ? <p className="text-ui-xs text-foreground-subtlest">and {filesFolder.listing.files.length - 5} more</p> : null}
          </section> : null}
          {showSuggestions ? <section aria-label="Suggestions" className="min-w-0 border-t border-border/60 pt-4"><h3 className="mb-2 text-ui-sm font-medium text-foreground-subtle">Suggestions</h3>
            {suggestions.length ? suggestions.map((item) => <LandingLink key={item.id} item={item} />) : <p className="text-ui-sm text-foreground-subtlest" role="status">{suggestionStatus}</p>}
          </section> : null}
          <section aria-label="Installed tools" className="min-w-0 border-t border-border/60 pt-4"><div className="mb-2 flex flex-wrap items-center gap-1"><h3 className="mr-auto text-ui-sm font-medium text-foreground-subtle">Plugins & MCP servers</h3>{onOpenToolSettings ? <><Button type="button" variant="ghost-muted" size="sm" className="text-ui-sm" data-workbench-manage-tools="plugins" onClick={() => onOpenToolSettings({ section: "plugins" })}>Manage plugins</Button><Button type="button" variant="ghost-muted" size="sm" className="text-ui-sm" data-workbench-manage-tools="mcp" onClick={() => onOpenToolSettings({ section: "mcp" })}>Manage MCP servers</Button></> : null}</div>
            {installed.status === "ready" ? <>
              {installed.incomplete ? <p className="mb-2 text-ui-sm text-foreground-subtle" role="status">Some installed tools could not be read.</p> : null}
              {installed.entries.length ? onSelectPlugin ? <ReferenceableInstalledTools workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} remoteSessionId={remoteSessionId} sessionId={sessionId} entries={installed.entries} incomplete={installed.incomplete} onSelectPlugin={onSelectPlugin} onOpenToolSettings={onOpenToolSettings} /> : installed.entries.map((entry) => <InstalledToolRow key={entry.id} entry={entry} onOpenToolSettings={onOpenToolSettings} />) : !installed.incomplete ? <p className="text-ui-sm text-foreground-subtlest">No installed tools found for this workspace.</p> : null}
            </> : <p className="text-ui-sm text-foreground-subtlest" role="status">{installed.status === "loading" ? "Loading installed tools…" : installed.status === "error" ? "Installed tools could not be loaded." : "Installed tools are unavailable in this view."}</p>}
          </section>
          {recent.length > 0 ? <section aria-label="Recently closed" className="min-w-0 border-t border-border/60 pt-4"><h3 className="mb-2 flex items-center gap-2 text-ui-sm font-medium text-foreground-subtle"><Clock3Icon className="size-3.5 text-foreground-subtle" aria-hidden="true" />Recently closed</h3>
            {recent.slice(0, 5).map((item) => <LandingLink key={item.id} item={item} />)}
          </section> : null}
        </div>
      </div>
    </div>
  );
}

function ReferenceableInstalledTools({ workspacePath, workspaceIdentity, remoteSessionId, sessionId, entries, incomplete, onSelectPlugin, onOpenToolSettings }: {
  workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string | null;
  entries: WorkbenchInstalledTool[]; incomplete?: boolean; onSelectPlugin: (mention: ComposerMentionPrefill) => void;
  onOpenToolSettings?: (target: WorkbenchToolSettingsTarget) => void;
}) {
  const catalog = usePluginReferenceCatalog(workspacePath, workspaceIdentity, sessionId, true, { preferredRemoteSessionId: remoteSessionId, dedupeSessionRequest: true });
  return entries.map((entry) => {
    const reference = catalog.entries.find((item) => item.pluginId === entry.target.pluginId);
    const mention = incomplete ? null : workbenchPluginMention(entry, reference);
    const reason = entry.pluginUseBlockedReason ?? (incomplete ? "Installed plugin data is incomplete" : catalog.loading ? "Loading chat availability" : reference?.conflictingPluginIds.length ? "This plugin name conflicts with another installed plugin" : "This plugin is unavailable to this chat");
    return <InstalledToolRow key={entry.id} entry={entry} onOpenToolSettings={onOpenToolSettings} useInChat={entry.target.section === "plugins" ? { onPick: mention ? () => onSelectPlugin(mention) : undefined, disabledReason: mention ? undefined : reason } : undefined} />;
  });
}

function InstalledToolRow({ entry, onOpenToolSettings, useInChat }: {
  entry: WorkbenchInstalledTool;
  onOpenToolSettings?: (target: WorkbenchToolSettingsTarget) => void;
  useInChat?: { onPick?: () => void; disabledReason?: string };
}) {
  const open = useInChat ? useInChat.onPick : onOpenToolSettings ? () => onOpenToolSettings(entry.target) : undefined;
  const title = useInChat ? useInChat.disabledReason ?? `Use ${entry.label} in chat` : onOpenToolSettings ? `Manage ${entry.label}` : "Tool settings are unavailable in this view";
  return <div className="group flex min-w-0 items-center gap-1">
    <Button variant="ghost" disabled={!open} title={title} className="h-auto min-h-9 min-w-0 flex-1 justify-start gap-2 px-2 py-1.5 text-ui-base" onClick={open} data-installed-tool-id={entry.id}>
      <BlocksIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate font-medium text-foreground">{entry.label}</span>
        <span className="block truncate text-ui-sm font-normal text-foreground-subtle">{entry.detail}{useInChat?.onPick ? " · Use in chat" : ""}</span>
      </span>
      {!useInChat ? <ArrowUpRightIcon className="size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" /> : null}
    </Button>
    {useInChat && onOpenToolSettings ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Manage ${entry.label}`}
        title={`Manage ${entry.label}`}
        className="size-7 shrink-0 text-foreground-subtle opacity-60 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        onClick={() => onOpenToolSettings(entry.target)}
      >
        <Settings2Icon className="size-3.5" aria-hidden="true" />
      </Button>
    ) : null}
  </div>;
}

function LandingLink({ item }: { item: WorkbenchLandingLink }) {
  return <Button variant="ghost" className="h-auto min-h-10 w-full min-w-0 justify-start gap-2 px-2 py-2 text-ui-sm" onClick={item.onOpen} data-workbench-landing-link={item.id}>
    <span className="min-w-0 flex-1 text-left"><span className="block truncate">{item.label}</span>{item.detail ? <span className="block truncate text-ui-xs font-normal text-foreground-subtlest">{item.detail}</span> : null}</span><ArrowUpRightIcon className="size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
  </Button>;
}
