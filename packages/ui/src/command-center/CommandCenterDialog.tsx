/* eslint-disable max-lines -- Collect search results in three categories — commands, tasks, and files — divided into result sections. */
import { pickKey, rankByPicks, recordPick } from "@/command-center/commandCenterPicks.js";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { unpackWorkspaceFileEntries } from "@orvlet/shared/workspaceFileEntriesCodec";
import { fetchWorkspaceFileEntriesPacked } from "@/workspace-file-search/fetchWorkspaceFileEntries.js";
import { Command as CommandPrimitive } from "cmdk";
import {
  ChevronDownIcon,
  CpuIcon,
  FileIcon,
  ListIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  RocketIcon,
  SearchIcon,
  TerminalSquareIcon,
  Trash2Icon,
} from "lucide-react";
import type { WorkspaceFileEntry, OrvletTaskChangeSummary, OrvletTaskMeta } from "@orvlet/shared";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { HighlightedMatchText } from "@/quickpick/HighlightedMatchText.js";
import { QUICK_PICK_SECTION_ORDER, type QuickPickCommand } from "@/quickpick/quickPickCommands.js";
import { QUICK_PICK_ICON_BY_KIND } from "@/quickpick/quickPickCommandIcons.js";
import {
  quickPickCommandClassName,
  quickPickDialogClassName,
  quickPickItemClassName,
  quickPickListClassName,
  quickPickMetadataClassName,
  quickPickShortcutPillClassName,
} from "@/quickpick/quickPickStyles.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { ChatSearchResultHighlightRequest } from "@/v4/legacyChatViewTypes.js";
import {
  CommandCenterExecutionResults,
  useCommandCenterExecutionState,
} from "@/command-center/CommandCenterExecutionResults.js";
import { CommandCenterSettingsResults, useSettingsSearchMatches } from "@/command-center/CommandCenterSettingsResults.js";
import { readTerminalBufferLines, searchTerminalScrollbacks, terminalMatchQuery } from "@/terminal/terminalScrollbackSearch.js";
import { useTerminalInstances } from "@/terminal/terminalInstanceRegistry.js";
import { runTerminalSearchForElement } from "@/terminal/terminalSearch.js";
import {
  clearCommandCenterSearchHistory,
  pushCommandCenterSearchHistory,
  readCommandCenterSearchHistory,
  type CommandCenterSearchHistoryEntry,
  type CommandCenterSearchScope,
} from "@/command-center/commandCenterSearchHistory.js";

const EMPTY_QUICK_PICK_COMMANDS: QuickPickCommand[] = [];
const EMPTY_COMMAND_CENTER_WORKSPACE_TABS: WorkspaceTabState[] = [];
const COMMAND_CENTER_SECTION_LIMIT = 3;
const COMMAND_CENTER_CONTEXT_SECTION_LIMIT = 3;
const COMMAND_CENTER_FILE_RESULT_LIMIT = 80;
const COMMAND_CENTER_TASK_RESULT_LIMIT = 80;
const commandCenterDialogClassName = cn(
  quickPickDialogClassName,
  // The Command Center is a floating search at the top of the window.
  "top-16 max-h-[calc(100dvh-4.5rem)] -translate-y-0 sm:top-20 sm:max-h-[calc(100dvh-6rem)]",
);
const commandCenterListClassName = cn(
  quickPickListClassName,
  "max-h-[min(406px,calc(100dvh-15rem))] pb-2",
);

type CommandCenterSectionId = "commands" | "conversations" | "files" | "terminals";
type TaskSearchResultItem = OrvletTaskMeta & {
  searchSnippet?: string;
  searchSnippets?: string[];
};
type TaskChangedFileSummary = OrvletTaskChangeSummary["files"][number];
type TaskSearchResultRow = {
  key: string;
  task: TaskSearchResultItem;
  searchSnippet?: string;
  snippetIndex?: number;
};

function getWorkspaceFileDirectory(entry: WorkspaceFileEntry): string {
  const slashIndex = entry.relativePath.lastIndexOf("/");
  return slashIndex === -1 ? "" : entry.relativePath.slice(0, slashIndex);
}

function buildWorkspaceFileSearchText(entry: WorkspaceFileEntry): string {
  return `${entry.name} ${entry.relativePath}`.toLocaleLowerCase();
}

function filterWorkspaceFileEntries(
  entries: readonly WorkspaceFileEntry[],
  query: string,
): WorkspaceFileEntry[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) {
    return [];
  }

  const parts = normalizedQuery.split(/\s+/).filter(Boolean);
  return entries
    .filter((entry) => entry.type === "file")
    .filter((entry) => {
      const searchText = buildWorkspaceFileSearchText(entry);
      return parts.every((part) => searchText.includes(part));
    })
    .slice(0, COMMAND_CENTER_FILE_RESULT_LIMIT);
}

function normalizeSnippetForDedupe(snippet: string): string {
  return snippet
    .replace(/^\.\.\./, "")
    .replace(/\.\.\.$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

function getUniqueTaskSearchSnippets(task: TaskSearchResultItem): string[] {
  const snippets = task.searchSnippets?.length
    ? task.searchSnippets
    : task.searchSnippet
      ? [task.searchSnippet]
      : [];
  const seen = new Set<string>();
  const uniqueSnippets: string[] = [];
  for (const snippet of snippets) {
    const normalized = normalizeSnippetForDedupe(snippet);
    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    uniqueSnippets.push(snippet);
  }

  return uniqueSnippets;
}

function getTaskTitle(task: OrvletTaskMeta, untitledLabel: string): string {
  return task.title.trim() || untitledLabel;
}

function compareRecentChangedFiles(left: TaskChangedFileSummary, right: TaskChangedFileSummary) {
  if (right.lastTurnIndex !== left.lastTurnIndex) {
    return right.lastTurnIndex - left.lastTurnIndex;
  }
  if (right.writeCount !== left.writeCount) {
    return right.writeCount - left.writeCount;
  }
  return left.path.localeCompare(right.path);
}

function resolveQueryScope(rawQuery: string): {
  query: string;
  scope: CommandCenterSearchScope;
  explicitScope: boolean;
} {
  const trimmed = rawQuery.trimStart();
  const prefix = trimmed[0];
  if (prefix === ">") {
    return { query: trimmed.slice(1).trimStart(), scope: "commands", explicitScope: true };
  }
  if (prefix === "#") {
    return { query: trimmed.slice(1).trimStart(), scope: "conversations", explicitScope: true };
  }
  if (prefix === "@") {
    return { query: trimmed.slice(1).trimStart(), scope: "files", explicitScope: true };
  }
  if (prefix === "!") {
    return { query: trimmed.slice(1).trimStart(), scope: "terminals", explicitScope: true };
  }

  return { query: rawQuery.trim(), scope: "all", explicitScope: false };
}

function matchesCommand(command: QuickPickCommand, title: string, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) {
    return true;
  }

  const searchText = `${title} ${command.keywords.join(" ")}`.toLocaleLowerCase();
  return normalizedQuery
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => searchText.includes(part));
}

function buildTaskResultRows(params: {
  tasks: readonly TaskSearchResultItem[];
  query: string;
}): TaskSearchResultRow[] {
  const rows: TaskSearchResultRow[] = [];
  const taskByKey = new Map<string, TaskSearchResultItem>();

  for (const task of params.tasks) {
    const taskKey = `${task.workspaceIdentity?.trim() || task.workspacePath}:${task.taskId}`;
    const existingTask = taskByKey.get(taskKey);
    if (!existingTask) {
      taskByKey.set(taskKey, task);
      continue;
    }

    taskByKey.set(taskKey, {
      ...existingTask,
      searchSnippets: [
        ...getUniqueTaskSearchSnippets(existingTask),
        ...getUniqueTaskSearchSnippets(task),
      ],
    });
  }

  for (const task of taskByKey.values()) {
    const taskKey = `${task.workspaceIdentity?.trim() || task.workspacePath}:${task.taskId}`;
    const snippets = params.query ? getUniqueTaskSearchSnippets(task) : [];
    if (snippets.length === 0) {
      rows.push({ key: taskKey, task });
      continue;
    }

    snippets.forEach((snippet, snippetIndex) => {
      rows.push({
        key: `${taskKey}:${snippetIndex}`,
        task,
        searchSnippet: snippet,
        snippetIndex,
      });
    });
  }

  return rows;
}

function CommandCenterScopeButton({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        // scope tabs Interactive range switch button, press DESIGN.md The role belongs to
        // common buttons, should be used text-ui-base; cannot be used text-ui-xs (10px, badge/
        // counter Special), otherwise the letter is too small. at the same time with the upper search input box (text-ui-base) Keep in consistency.
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-ui-base font-medium leading-none transition-colors",
        active
          ? "border-border-hover bg-selected text-foreground"
          : "border-transparent text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
      )}
    >
      {children}
      <span>{label}</span>
    </button>
  );
}

/**
 * Search for history chip of scope Previous Post (As commands → ">").
 * It is used as an independent function CommandCenterSearchHistory The components are reused.
 */
function scopeToPrefix(scope: CommandCenterSearchScope): string {
  switch (scope) {
    case "commands":
      return ">";
    case "conversations":
      return "#";
    case "files":
      return "@";
    case "terminals":
      return "!";
    default:
      return "";
  }
}

/**
 * Talk search results time.
 * Independent components are easy to reuse and single-test; DESIGN.md The relative time in the list item belongs to
 * secondary copy, Use of text-ui-sm (No need text-ui-xs, Avoid the small).
 */
function CommandCenterConversationTimestamp({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "max-w-12 shrink-0 truncate font-sans text-ui-sm tracking-normal text-foreground-subtlest",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * Command Center Search Historic Zone: Title of the Division + History chip + Cleaning/Open the button.
 * from CommandCenterDialog The Union JSX It is easy to reuse and test.
 *
 * The meaning of the word ( DESIGN.md):
 * - Title of division: text-ui-sm (section label / helper text)
 * - History chip The search word: text-ui-base (Readable content, consistent with the subject of the list)
 * - chip within scope The Preview: text-ui-xs (badge Label, less than the subject level forming level)
 */
function CommandCenterSearchHistory({
  entries,
  expanded,
  onToggleExpanded,
  onPickEntry,
  onClear,
  historyLabel,
  clearLabel,
  expandLabel,
  collapseLabel,
}: {
  entries: CommandCenterSearchHistoryEntry[];
  expanded: boolean;
  onToggleExpanded: () => void;
  onPickEntry: (entry: CommandCenterSearchHistoryEntry) => void;
  onClear: () => void;
  historyLabel: string;
  clearLabel: string;
  expandLabel: string;
  collapseLabel: string;
}) {
  const canExpand = entries.length > 6;
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-2 text-ui-sm font-medium text-foreground-subtle">
        <span>{historyLabel}</span>
        <button
          type="button"
          aria-label={clearLabel}
          className="ml-auto inline-grid size-6 place-items-center rounded-md text-foreground-subtlest hover:bg-surface-hover hover:text-foreground"
          onClick={onClear}
        >
          <Trash2Icon className="size-3.5" />
        </button>
      </div>
      <div
        className={cn(
          "relative flex flex-wrap gap-1.5 overflow-hidden px-3 pt-1 pb-2 pr-11",
          expanded ? "" : "max-h-[34px]",
        )}
      >
        {entries.map((entry) => {
          const prefix = scopeToPrefix(entry.scope);
          return (
            <button
              key={`${entry.scope}:${entry.query}:${entry.updatedAt}`}
              type="button"
              // text-ui-base by --ui-font-size (12–20px)Untouched, not fixed h-5
              // otherwise 20px Under the name of the area ( 20px - 2px The Framework = 18px)Not to put on the box,
              // Co-working with the external overflow-hidden Cut the text. change min-h-5 + py-0.5 + leading-none
              // The high level is increasing, guaranteed 12–20px The whole range can be read.
              className="inline-flex min-h-5 max-w-44 shrink-0 items-center gap-1 rounded-full border border-border px-2 py-0.5 leading-none text-ui-base text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
              onClick={() => onPickEntry(entry)}
            >
              {prefix ? <span className="font-mono text-ui-xs text-brand">{prefix}</span> : null}
              <span className="min-w-0 truncate">{entry.query}</span>
            </button>
          );
        })}
        {canExpand ? (
          <button
            type="button"
            aria-label={expanded ? collapseLabel : expandLabel}
            className="absolute top-1 right-3 inline-grid size-6 place-items-center rounded-md text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
            onClick={onToggleExpanded}
          >
            <ChevronDownIcon
              className={cn("size-3.5 transition-transform", expanded ? "rotate-180" : "")}
            />
          </button>
        ) : null}
      </div>
    </>
  );
}

export const CommandCenterDialog = memo(function CommandCenterDialogComponent({
  open,
  commands,
  workspaceAbsPath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  activeTaskId,
  activeTaskChangeSummary,
  workspaceTabs,
  onOpenChange,
  onSelectTask,
  onSearchResultHighlightRequest,
  onOpenCodeViewer,
  presetQuery,
}: {
  open: boolean;
  /**
   * Text the Search tasks shortcut asked for (specs/shortcuts-and-spotlight.md). A new `id` puts
   * `# <text>` (the conversations scope) in the search field.
   */
  presetQuery?: { text: string; id: number } | null;
  commands: QuickPickCommand[];
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string | null;
  activeTaskId?: string | null;
  activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  workspaceTabs: WorkspaceTabState[];
  onOpenChange: (open: boolean) => void;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
  ) => void;
  onSearchResultHighlightRequest?: (
    request: Omit<ChatSearchResultHighlightRequest, "requestId">,
  ) => void;
  onOpenCodeViewer: (source: CodeViewerSource) => void;
}) {
  const { fileService } = useServices();
  const { intl } = useOrvletIntl();
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const [rawQuery, setRawQuery] = useState("");
  const [manualScope, setManualScope] = useState<CommandCenterSearchScope>("all");
  const [expandedSections, setExpandedSections] = useState<Set<CommandCenterSectionId>>(
    () => new Set(),
  );
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<CommandCenterSearchHistoryEntry[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);
  const [workspaceFilesLoading, setWorkspaceFilesLoading] = useState(false);
  const [workspaceFilesError, setWorkspaceFilesError] = useState<string | null>(null);
  const [loadedWorkspaceKey, setLoadedWorkspaceKey] = useState<string | null>(null);
  // The performance repair: Command Center No need to follow when closed chat streaming Repeat orders, tasks and recent changes.
  // retain hooks Order, but lower the closed mode input to empty, avoiding hiding the bullet window in each token The result area is restored.
  const effectiveCommands = open ? commands : EMPTY_QUICK_PICK_COMMANDS;
  const effectiveWorkspaceTabs = open ? workspaceTabs : EMPTY_COMMAND_CENTER_WORKSPACE_TABS;
  const effectiveActiveTaskChangeSummary = open ? activeTaskChangeSummary : null;
  const resolvedQuery = useMemo(() => resolveQueryScope(rawQuery), [rawQuery]);
  const activeScope = resolvedQuery.explicitScope ? resolvedQuery.scope : manualScope;
  const searchQuery = resolvedQuery.query;
  const hasSearchQuery = searchQuery.trim().length > 0;
  const searchConversations =
    open && hasSearchQuery && (activeScope === "all" || activeScope === "conversations");
  const searchFiles = open && hasSearchQuery && (activeScope === "all" || activeScope === "files");
  const searchTerminals = open && hasSearchQuery && (activeScope === "all" || activeScope === "terminals");
  const terminalEntries = useTerminalInstances();
  const searchWorkspaceTabs = useMemo(
    () => (searchConversations ? effectiveWorkspaceTabs : []),
    [effectiveWorkspaceTabs, searchConversations],
  );
  const currentWorkspaceTabs = useMemo(
    () =>
      effectiveWorkspaceTabs.filter(
        (tab) => (tab.workspaceIdentity?.trim() || tab.workspacePath) === workspaceKey,
      ),
    [effectiveWorkspaceTabs, workspaceKey],
  );
  const recentTaskWorkspaceTabs = useMemo(
    () => (open && !hasSearchQuery ? currentWorkspaceTabs : []),
    [currentWorkspaceTabs, hasSearchQuery, open],
  );
  const taskList = useGlobalTaskList({
    kind: "active",
    workspaceTabs: searchWorkspaceTabs,
    sortBy: "updated",
    searchQuery,
    expanded: false,
    collapsedLimit: COMMAND_CENTER_TASK_RESULT_LIMIT,
  });
  const recentTaskList = useGlobalTaskList({
    kind: "active",
    workspaceTabs: recentTaskWorkspaceTabs,
    sortBy: "updated",
    searchQuery: "",
    expanded: false,
    collapsedLimit:
      activeScope === "conversations"
        ? COMMAND_CENTER_TASK_RESULT_LIMIT + (activeTaskId ? 1 : 0)
        : COMMAND_CENTER_CONTEXT_SECTION_LIMIT + (activeTaskId ? 1 : 0),
  });
  const { resolve: resolveProjectName } = useProjectDisplayNames();
  const workspaceLabelByKey = useMemo(
    () =>
      new Map(
        effectiveWorkspaceTabs.map((tab) => [
          tab.workspaceIdentity?.trim() || tab.workspacePath,
          resolveProjectName(tab, tab.label),
        ]),
      ),
    [effectiveWorkspaceTabs, resolveProjectName],
  );
  const commandOptions = useMemo(
    () =>
      effectiveCommands
        .map((command) => ({
          command,
          title: intl.formatMessage({ id: command.titleId }),
        }))
        .filter(({ command, title }) => matchesCommand(command, title, searchQuery)),
    [effectiveCommands, intl, searchQuery],
  );
  const commandOptionsBySection = useMemo(
    () =>
      QUICK_PICK_SECTION_ORDER.map((sectionId) => ({
        sectionId,
        commands: commandOptions.filter(({ command }) => command.sectionId === sectionId),
      })).filter((section) => section.commands.length > 0),
    [commandOptions],
  );
  const conversationRows = useMemo(
    () => buildTaskResultRows({ tasks: taskList.items, query: searchQuery }),
    [searchQuery, taskList.items],
  );
  const fileRows = useMemo(
    () => filterWorkspaceFileEntries(workspaceFiles, searchQuery),
    [searchQuery, workspaceFiles],
  );
  const terminalRows = useMemo(() => {
    if (!searchTerminals) return [];
    return searchTerminalScrollbacks(
      terminalEntries.map((entry) => ({
        sessionId: entry.sessionId,
        label: entry.label || entry.cwd,
        lines: readTerminalBufferLines(entry.term),
      })),
      searchQuery,
    );
  }, [searchTerminals, searchQuery, terminalEntries]);
  const recentChangeRows = useMemo(
    () => [...(effectiveActiveTaskChangeSummary?.files ?? [])].sort(compareRecentChangedFiles),
    [effectiveActiveTaskChangeSummary],
  );
  const recentChangePreviewRows = useMemo(
    () => recentChangeRows.slice(0, COMMAND_CENTER_CONTEXT_SECTION_LIMIT),
    [recentChangeRows],
  );
  // Row 3195: threads you open often and lately come first; `picksVersion` re-ranks after a pick.
  const [picksVersion, setPicksVersion] = useState(0);
  const taskPickKey = (task: OrvletTaskMeta) => pickKey(task.workspaceIdentity?.trim() || task.workspacePath, task.taskId);
  const recentTaskRows = useMemo(
    () => rankByPicks(recentTaskList.items, taskPickKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recentTaskList.items, picksVersion],
  );
  const recentTaskPreviewRows = useMemo(
    () => recentTaskRows.slice(0, COMMAND_CENTER_CONTEXT_SECTION_LIMIT),
    [recentTaskRows],
  );
  // Only a new preset (its id) fills the field; typing afterwards is the user's.
  const appliedPresetIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!open || !presetQuery || appliedPresetIdRef.current === presetQuery.id) return;
    appliedPresetIdRef.current = presetQuery.id;
    setRawQuery(presetQuery.text ? `# ${presetQuery.text}` : "#");
  }, [open, presetQuery]);

  useEffect(() => {
    if (open) {
      setHistoryEntries(readCommandCenterSearchHistory(workspaceKey));
      return;
    }

    setRawQuery("");
    setManualScope("all");
    setExpandedSections(new Set());
    setHistoryExpanded(false);
  }, [open, workspaceKey]);

  useEffect(() => {
    setExpandedSections(new Set());
  }, [activeScope, searchQuery]);

  useEffect(() => {
    setWorkspaceFiles([]);
    setWorkspaceFilesError(null);
    setWorkspaceFilesLoading(false);
    setLoadedWorkspaceKey(null);
  }, [workspaceKey]);

  useEffect(() => {
    if (!searchFiles || loadedWorkspaceKey === workspaceKey) {
      return;
    }

    let cancelled = false;
    setWorkspaceFilesLoading(true);
    setWorkspaceFilesError(null);
    void fetchWorkspaceFileEntriesPacked(fileService, workspaceAbsPath)
      .then((result) => {
        // Host Returning the line packed The string (evit the large number of structural cloning groups), here one-time dispackage.
        const entries = unpackWorkspaceFileEntries(result, workspaceAbsPath);
        if (cancelled) {
          return;
        }

        setWorkspaceFiles(entries);
        setLoadedWorkspaceKey(workspaceKey);
      })
      .catch((error) => {
        if (!cancelled) {
          setWorkspaceFilesError(String(error));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setWorkspaceFilesLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [fileService, loadedWorkspaceKey, searchFiles, workspaceAbsPath, workspaceKey]);

  const rememberSearch = useCallback(
    (scope: CommandCenterSearchScope = activeScope) => {
      if (!hasSearchQuery) {
        return;
      }

      setHistoryEntries(
        pushCommandCenterSearchHistory({
          workspaceKey,
          query: searchQuery,
          scope,
        }),
      );
    },
    [activeScope, hasSearchQuery, searchQuery, workspaceKey],
  );

  const closeDialog = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  const runCommand = useCallback(
    (command: QuickPickCommand) => {
      rememberSearch("commands");
      closeDialog();
      void Promise.resolve(command.run()).catch((error) => {
        logger.error("[CommandCenter] Command to fail", {
          commandId: command.id,
          error,
        });
        toast(
          intl.formatMessage(
            { id: "quickPick.commandFailed" },
            {
              error: error instanceof Error ? error.message : String(error),
            },
          ),
        );
      });
    },
    [closeDialog, intl, rememberSearch],
  );

  const selectTask = useCallback(
    (row: TaskSearchResultRow) => {
      recordPick(taskPickKey(row.task));
      setPicksVersion((value) => value + 1);
      rememberSearch("conversations");
      onSearchResultHighlightRequest?.({
        taskId: row.task.taskId,
        workspacePath: row.task.workspacePath,
        workspaceIdentity: row.task.workspaceIdentity,
        query: searchQuery,
        snippet: row.searchSnippet?.trim() || row.task.searchSnippet?.trim() || undefined,
        snippetIndex: row.snippetIndex,
      });
      onSelectTask(row.task.workspacePath, row.task.taskId, row.task.workspaceIdentity);
      closeDialog();
    },
    [closeDialog, onSearchResultHighlightRequest, onSelectTask, rememberSearch, searchQuery],
  );

  const selectFile = useCallback(
    (entry: WorkspaceFileEntry) => {
      rememberSearch("files");
      onOpenCodeViewer({
        type: "file",
        title: entry.name,
        path: entry.path,
      });
      closeDialog();
    },
    [closeDialog, onOpenCodeViewer, rememberSearch],
  );

  const selectRecentChange = useCallback(
    (file: TaskChangedFileSummary) => {
      closeDialog();
      const relativePath = toWorkspaceRelativePath(workspaceAbsPath, file.path);
      onOpenCodeViewer({
        type: "file",
        title: getPathLeaf(relativePath) || relativePath,
        path: file.path,
      });
    },
    [closeDialog, onOpenCodeViewer, workspaceAbsPath],
  );

  const selectRecentTask = useCallback(
    (task: OrvletTaskMeta) => {
      recordPick(taskPickKey(task));
      setPicksVersion((value) => value + 1);
      onSelectTask(task.workspacePath, task.taskId, task.workspaceIdentity);
      closeDialog();
    },
    [closeDialog, onSelectTask],
  );

  const selectTerminalMatch = useCallback(
    (match: (typeof terminalRows)[number]) => {
      rememberSearch("terminals");
      onOpenChange(false);
      const entry = terminalEntries.find((candidate) => candidate.sessionId === match.sessionId);
      if (!entry) return;
      entry.focus();
      if (!runTerminalSearchForElement(entry.term.element, "open", terminalMatchQuery(searchQuery))) {
        entry.openSearch?.(terminalMatchQuery(searchQuery));
      }
    },
    [onOpenChange, rememberSearch, searchQuery, terminalEntries],
  );

  const setScope = useCallback(
    (scope: CommandCenterSearchScope) => {
      setManualScope(scope);
      if (resolvedQuery.explicitScope) {
        setRawQuery(searchQuery);
      }
    },
    [resolvedQuery.explicitScope, searchQuery],
  );

  const shouldShowCommandSection = activeScope === "all" || activeScope === "commands";
  const shouldShowExecutionSection =
    activeScope === "all" || activeScope === "commands" || activeScope === "models";
  const shouldShowConversationSection = activeScope === "all" || activeScope === "conversations";
  const shouldShowFileSection = activeScope === "all" || activeScope === "files";
  const shouldShowTerminalSection = activeScope === "all" || activeScope === "terminals";
  const executionState = useCommandCenterExecutionState({
    open: open && shouldShowExecutionSection,
    workspaceAbsPath,
    workspaceIdentity,
    remoteSessionId: workspaceRemoteSessionId,
    activeTaskId,
    query: searchQuery,
    onClose: closeDialog,
    onRememberSearch: () => rememberSearch(activeScope === "models" ? "models" : "commands"),
  });
  const showHistory = !hasSearchQuery && historyEntries.length > 0;

  const renderMoreRow = (sectionId: CommandCenterSectionId, count: number) => {
    if (expandedSections.has(sectionId) || count <= COMMAND_CENTER_SECTION_LIMIT) {
      return null;
    }

    return (
      <button
        type="button"
        className="mt-0.5 flex min-h-7 w-full items-center gap-1.5 rounded-xl px-2.5 pl-8 text-left text-ui-base text-foreground-subtle hover:bg-menu-hover hover:text-foreground"
        onClick={() => setExpandedSections((current) => new Set(current).add(sectionId))}
      >
        {intl.formatMessage({ id: "commandCenter.moreResults" })}
        <ChevronDownIcon className="size-3.5" />
      </button>
    );
  };

  const renderRecentChangesSection = ({
    rows = recentChangePreviewRows,
    showEmpty = false,
  }: {
    rows?: TaskChangedFileSummary[];
    showEmpty?: boolean;
  } = {}) => {
    if (hasSearchQuery || (rows.length === 0 && !showEmpty)) {
      return null;
    }

    return (
      <CommandGroup heading={intl.formatMessage({ id: "commandCenter.section.recentChanges" })}>
        {rows.length === 0 ? (
          <CommandEmpty className="px-4 py-5 text-foreground-subtle">
            {intl.formatMessage({ id: "commandCenter.empty.recentChanges" })}
          </CommandEmpty>
        ) : null}
        {rows.map((file) => {
          const relativePath = toWorkspaceRelativePath(workspaceAbsPath, file.path);
          const descriptor = resolveFileDisplayDescriptor(file.path);
          return (
            <CommandItem
              key={file.path}
              value={`${relativePath} +${file.added} -${file.removed}`}
              className={quickPickItemClassName}
              onSelect={() => selectRecentChange(file)}
            >
              <FileDisplayIcon src={descriptor.fileIconSrc} size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{relativePath}</span>
              <CommandShortcut className={quickPickMetadataClassName}>
                <span className="text-diff-added">+{file.added}</span>{" "}
                <span className="text-diff-removed">-{file.removed}</span>
              </CommandShortcut>
            </CommandItem>
          );
        })}
      </CommandGroup>
    );
  };

  const renderRecentTasksSection = ({
    rows = recentTaskPreviewRows,
    showEmpty = false,
  }: {
    rows?: OrvletTaskMeta[];
    showEmpty?: boolean;
  } = {}) => {
    if (hasSearchQuery || (rows.length === 0 && !showEmpty)) {
      return null;
    }

    return (
      <CommandGroup heading={intl.formatMessage({ id: "commandCenter.section.recentTasks" })}>
        {rows.length === 0 ? (
          <CommandEmpty className="px-4 py-5 text-foreground-subtle">
            {intl.formatMessage({ id: "commandCenter.empty.recentTasks" })}
          </CommandEmpty>
        ) : null}
        {rows.map((task) => {
          const title = getTaskTitle(task, intl.formatMessage({ id: "taskList.untitled" }));
          return (
            <CommandItem
              key={`${task.workspaceIdentity?.trim() || task.workspacePath}:${task.taskId}`}
              value={`${title} ${task.workspacePath}`}
              aria-current={task.taskId === activeTaskId ? "true" : undefined}
              className={quickPickItemClassName}
              onSelect={() => selectRecentTask(task)}
            >
              <MessageSquareIcon className="size-3.5 text-foreground-subtle" />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <CommandShortcut className={quickPickMetadataClassName}>
                {task.taskId === activeTaskId ? "Current" : formatTaskRelativeTime(task.updatedAt, intl)}
              </CommandShortcut>
            </CommandItem>
          );
        })}
      </CommandGroup>
    );
  };

  const renderCommandSections = () => {
    if (!shouldShowCommandSection || commandOptionsBySection.length === 0) {
      return null;
    }

    return commandOptionsBySection.map((section) => {
      const visibleCommands = hasSearchQuery
        ? section.commands
        : section.commands.filter(({ command }) => !command.disabled);
      if (visibleCommands.length === 0) return null;
      return (
        <CommandGroup
          key={section.sectionId}
          heading={intl.formatMessage({
            id: `quickPick.section.${section.sectionId}`,
          })}
        >
          {visibleCommands.map(({ command, title }) => {
            const Icon = QUICK_PICK_ICON_BY_KIND[command.icon];
            return (
              <CommandItem
                key={command.id}
                // The command id keeps the selection value unique, so only one row is highlighted.
                value={`${command.id} ${title} ${command.keywords.join(" ")}`}
                disabled={command.disabled}
                className={quickPickItemClassName}
                onSelect={() => runCommand(command)}
              >
                <Icon className="size-3.5 text-foreground-subtle" />
                <span className="min-w-0 flex-1 truncate">
                  <HighlightedMatchText text={title} query={searchQuery} />
                </span>
                {command.shortcut ? (
                  <CommandShortcut className={quickPickShortcutPillClassName}>
                    {command.shortcut}
                  </CommandShortcut>
                ) : null}
              </CommandItem>
            );
          })}
        </CommandGroup>
      );
    });
  };

  const renderConversationSection = () => {
    if (
      !hasSearchQuery ||
      !shouldShowConversationSection ||
      (!taskList.loading && conversationRows.length === 0)
    ) {
      return null;
    }

    const visibleRows =
      activeScope === "conversations" || expandedSections.has("conversations")
        ? conversationRows
        : conversationRows.slice(0, COMMAND_CENTER_SECTION_LIMIT);
    return (
      <CommandGroup heading={intl.formatMessage({ id: "commandCenter.section.conversations" })}>
        {taskList.loading && conversationRows.length === 0 ? (
          <CommandEmpty className="px-4 py-5 text-foreground-subtle">
            {intl.formatMessage({ id: "taskSearch.loading" })}
          </CommandEmpty>
        ) : null}
        {visibleRows.map((row) => {
          const task = row.task;
          const title = getTaskTitle(task, intl.formatMessage({ id: "taskList.untitled" }));
          const workspaceLabel =
            workspaceLabelByKey.get(task.workspaceIdentity?.trim() || task.workspacePath) ??
            task.workspacePath;
          const searchSnippet = row.searchSnippet?.trim();
          return (
            <CommandItem
              key={row.key}
              value={`${title} ${workspaceLabel} ${searchSnippet ?? ""}`}
              className={quickPickItemClassName}
              onSelect={() => selectTask(row)}
            >
              <MessageSquareIcon className="size-3.5 text-foreground-subtle" />
              <span className="flex min-w-0 flex-1 flex-col justify-center py-0.5">
                <span className="truncate text-ui-base leading-5 font-normal text-foreground">
                  <HighlightedMatchText text={title} query={searchQuery} />
                </span>
                {searchSnippet ? (
                  <span className="min-w-0 truncate text-ui-base leading-4 text-foreground-subtle">
                    <HighlightedMatchText text={searchSnippet} query={searchQuery} />
                  </span>
                ) : null}
              </span>
              <CommandShortcut className={quickPickMetadataClassName}>
                {workspaceLabel}
              </CommandShortcut>
              <CommandCenterConversationTimestamp>
                {formatTaskRelativeTime(task.updatedAt, intl)}
              </CommandCenterConversationTimestamp>
            </CommandItem>
          );
        })}
        {activeScope === "all" ? renderMoreRow("conversations", conversationRows.length) : null}
      </CommandGroup>
    );
  };

  const renderTerminalSection = () => {
    if (!hasSearchQuery || !shouldShowTerminalSection || terminalRows.length === 0) {
      return null;
    }
    const visibleRows =
      activeScope === "terminals" || expandedSections.has("terminals")
        ? terminalRows
        : terminalRows.slice(0, COMMAND_CENTER_SECTION_LIMIT);
    return (
      <CommandGroup heading={intl.formatMessage({ id: "commandCenter.section.terminals" })}>
        {visibleRows.map((row) => (
          <CommandItem
            key={`${row.sessionId}:${row.line}`}
            value={`${row.label} line ${row.lineNumber} ${row.snippet}`}
            className={quickPickItemClassName}
            onSelect={() => selectTerminalMatch(row)}
          >
            <TerminalSquareIcon className="size-3.5 shrink-0 text-foreground-subtle" />
            <span className="flex min-w-0 flex-1 flex-col justify-center py-0.5">
              <span className="truncate text-ui-base leading-5 font-normal text-foreground">
                <HighlightedMatchText text={row.label} query={searchQuery} />
              </span>
              <span className="min-w-0 truncate text-ui-base leading-4 text-foreground-subtle">
                <HighlightedMatchText text={row.snippet} query={searchQuery} />
              </span>
            </span>
            <CommandShortcut className={quickPickMetadataClassName}>
              line {row.lineNumber}
            </CommandShortcut>
          </CommandItem>
        ))}
        {activeScope === "all" ? renderMoreRow("terminals", terminalRows.length) : null}
      </CommandGroup>
    );
  };

  const renderFileSection = () => {
    if (
      !hasSearchQuery ||
      !shouldShowFileSection ||
      (!workspaceFilesLoading && !workspaceFilesError && fileRows.length === 0)
    ) {
      return null;
    }

    const visibleRows =
      activeScope === "files" || expandedSections.has("files")
        ? fileRows
        : fileRows.slice(0, COMMAND_CENTER_SECTION_LIMIT);
    return (
      <CommandGroup heading={intl.formatMessage({ id: "commandCenter.section.files" })}>
        {workspaceFilesLoading && fileRows.length === 0 ? (
          <CommandEmpty className="px-4 py-5 text-foreground-subtle">
            {intl.formatMessage({ id: "sidePane.openFileLoading" })}
          </CommandEmpty>
        ) : workspaceFilesError ? (
          <CommandEmpty className="px-4 py-5 text-destructive">{workspaceFilesError}</CommandEmpty>
        ) : null}
        {visibleRows.map((entry) => {
          const descriptor = resolveFileDisplayDescriptor(entry.path);
          const directory = getWorkspaceFileDirectory(entry);
          return (
            <CommandItem
              key={entry.path}
              value={`${entry.name} ${entry.relativePath}`}
              className={quickPickItemClassName}
              onSelect={() => selectFile(entry)}
            >
              <FileDisplayIcon src={descriptor.fileIconSrc} size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                <HighlightedMatchText text={entry.name} query={searchQuery} />
              </span>
              {directory ? (
                <CommandShortcut className={quickPickMetadataClassName}>
                  <HighlightedMatchText text={directory} query={searchQuery} />
                </CommandShortcut>
              ) : null}
            </CommandItem>
          );
        })}
        {activeScope === "all" ? renderMoreRow("files", fileRows.length) : null}
      </CommandGroup>
    );
  };

  const settingsMatches = useSettingsSearchMatches(shouldShowCommandSection ? searchQuery : "");
  const hasAnySearchResults =
    settingsMatches.length > 0 ||
    (shouldShowExecutionSection && executionState.hasAnyResults) ||
    (shouldShowCommandSection && commandOptions.length > 0) ||
    (shouldShowConversationSection && conversationRows.length > 0) ||
    (shouldShowTerminalSection && terminalRows.length > 0) ||
    (shouldShowFileSection && fileRows.length > 0);
  const hasSearchStatus =
    taskList.loading ||
    workspaceFilesLoading ||
    (shouldShowFileSection && Boolean(workspaceFilesError));

  const renderDefaultSections = () => {
    switch (activeScope) {
      case "commands":
        return (
          <>
            <CommandCenterExecutionResults
              state={executionState}
              query={searchQuery}
              mode="commands-default"
            />
            {renderCommandSections()}
          </>
        );
      case "models":
        return (
          <CommandCenterExecutionResults
            state={executionState}
            query={searchQuery}
            mode="models-scope"
            showEmpty
          />
        );
      case "conversations":
        return renderRecentTasksSection({ rows: recentTaskRows, showEmpty: true });
      case "files":
        return renderRecentChangesSection({ rows: recentChangeRows, showEmpty: true });
      case "terminals":
        return (
          <CommandEmpty className="px-4 py-5 text-foreground-subtle">
            {intl.formatMessage({ id: "commandCenter.noResults" })}
          </CommandEmpty>
        );
      default:
        return (
          <>
            <CommandCenterExecutionResults
              state={executionState}
              query={searchQuery}
              mode="commands-default"
            />
            {renderRecentChangesSection()}
            {renderRecentTasksSection()}
            {renderCommandSections()}
          </>
        );
    }
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={intl.formatMessage({ id: "quickPick.title" })}
      description={intl.formatMessage({ id: "quickPick.description" })}
      className={commandCenterDialogClassName}
    >
      <Command
        shouldFilter={false}
        loop
        // Names the search field for screen readers; the placeholder is not a name.
        label={intl.formatMessage({ id: "quickPick.title" })}
        className={quickPickCommandClassName}
      >
        <div className="border-b border-border/80 px-3 pt-2.5 pb-1.5">
          <div className="flex h-8 items-center gap-2 rounded-lg border border-input-border bg-input px-2.5 transition-colors focus-within:bg-input-focused has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring">
            <SearchIcon className="size-4 shrink-0 text-foreground-subtle" />
            <CommandPrimitive.Input
              value={rawQuery}
              onValueChange={setRawQuery}
              placeholder={intl.formatMessage({
                id:
                  activeScope === "all"
                    ? "commandCenter.placeholder"
                    : `commandCenter.placeholder.${activeScope}`,
              })}
              className="min-w-0 flex-1 bg-transparent text-ui-base leading-6 text-foreground outline-none placeholder:text-foreground-subtlest"
            />
          </div>
          <div
            role="tablist"
            aria-label={intl.formatMessage({ id: "commandCenter.scopeTabs" })}
            className="mt-1 flex gap-1 overflow-x-auto p-1 scrollbar-hide"
          >
            <CommandCenterScopeButton
              active={activeScope === "all"}
              label={intl.formatMessage({ id: "commandCenter.scope.all" })}
              onClick={() => setScope("all")}
            >
              <ListIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
            <CommandCenterScopeButton
              active={activeScope === "commands"}
              label={intl.formatMessage({ id: "commandCenter.scope.commands" })}
              onClick={() => setScope("commands")}
            >
              <RocketIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
            <CommandCenterScopeButton
              active={activeScope === "models"}
              label={intl.formatMessage({ id: "commandCenter.scope.models" })}
              onClick={() => setScope("models")}
            >
              <CpuIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
            <CommandCenterScopeButton
              active={activeScope === "conversations"}
              label={intl.formatMessage({ id: "commandCenter.scope.conversations" })}
              onClick={() => setScope("conversations")}
            >
              <MessagesSquareIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
            <CommandCenterScopeButton
              active={activeScope === "files"}
              label={intl.formatMessage({ id: "commandCenter.scope.files" })}
              onClick={() => setScope("files")}
            >
              <FileIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
            <CommandCenterScopeButton
              active={activeScope === "terminals"}
              label={intl.formatMessage({ id: "commandCenter.scope.terminals" })}
              onClick={() => setScope("terminals")}
            >
              <TerminalSquareIcon className="size-3.5" aria-hidden="true" />
            </CommandCenterScopeButton>
          </div>
        </div>
        <CommandList className={commandCenterListClassName}>
          {!hasSearchQuery ? (
            renderDefaultSections()
          ) : hasAnySearchResults || hasSearchStatus ? (
            <>
              {shouldShowExecutionSection ? (
                <CommandCenterExecutionResults
                  state={executionState}
                  query={searchQuery}
                  mode={activeScope === "models" ? "models-scope" : "search"}
                />
              ) : null}
              {renderCommandSections()}
              <CommandCenterSettingsResults matches={settingsMatches} onClose={() => onOpenChange(false)} />
              {renderConversationSection()}
              {renderTerminalSection()}
              {renderFileSection()}
            </>
          ) : (
            <CommandEmpty className="px-4 py-8 text-foreground-subtle">
              {intl.formatMessage({ id: "commandCenter.noResults" })}
            </CommandEmpty>
          )}
        </CommandList>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-surface/50 px-3.5 py-2 text-ui-xs text-foreground-subtle">
          <span className="flex items-center gap-3.5">
            <span className="inline-flex items-center gap-1.5">
              <kbd className="rounded-sm border border-input-border bg-surface px-1.5 py-px font-mono text-ui-xs font-medium text-foreground-subtle">↑↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="rounded-sm border border-input-border bg-surface px-1.5 py-px font-mono text-ui-xs font-medium text-foreground-subtle">↵</kbd>
              <span>Open</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="rounded-sm border border-input-border bg-surface px-1.5 py-px font-mono text-ui-xs font-medium text-foreground-subtle">Esc</kbd>
              <span>Close</span>
            </span>
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            <kbd className="font-mono text-foreground">&gt;</kbd> actions · <kbd className="font-mono text-foreground">#</kbd> tasks · <kbd className="font-mono text-foreground">@</kbd> files · <kbd className="font-mono text-foreground">!</kbd> shell
          </span>
        </div>
        {showHistory ? (
          <CommandCenterSearchHistory
            entries={historyEntries}
            expanded={historyExpanded}
            onToggleExpanded={() => setHistoryExpanded((value) => !value)}
            onPickEntry={(entry) => {
              const prefix = scopeToPrefix(entry.scope);
              setManualScope(entry.scope);
              setRawQuery(prefix ? `${prefix}${entry.query}` : entry.query);
            }}
            onClear={() => {
              clearCommandCenterSearchHistory(workspaceKey);
              setHistoryEntries([]);
            }}
            historyLabel={intl.formatMessage({ id: "commandCenter.history" })}
            clearLabel={intl.formatMessage({ id: "commandCenter.clearHistory" })}
            expandLabel={intl.formatMessage({ id: "commandCenter.expandHistory" })}
            collapseLabel={intl.formatMessage({ id: "commandCenter.collapseHistory" })}
          />
        ) : null}
      </Command>
    </CommandDialog>
  );
});
