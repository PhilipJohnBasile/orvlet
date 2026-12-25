/* eslint-disable max-lines -- WorkspaceFileTree It requires a centralized editing of data, virtual lists, top-up and input operating status. */
import { scheduleShellPreload } from "@/editorWarm.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  ArrowLeft,
  ChevronsDownUpIcon,
  Copy,
  Ellipsis,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  normalizeAppearancePreferences,
  stripThemeNotices,
} from "@orvlet/shared/appearance-preferences";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import {
  TID_WORKSPACE_FILE_TREE_PANEL,
  TID_WORKSPACE_FILE_TREE_REFRESH_BUTTON,
} from "@orvlet/shared";
import {
  areWorkspaceFilePathsEqual,
  createCodeViewerSourceForWorkspaceFile,
  getWorkspaceFileGitStatus,
  getWorkspaceFileAncestorDirectories,
  getWorkspaceFileDirectoryChildDepth,
  filterWorkspaceFileTreeRows,
  isWorkspaceFileTreeDeletedFile,
  isWorkspaceFilePathInside,
  type WorkspaceFileGitStatus,
  type WorkspaceFileTreeRow,
} from "@/workspace-file-tree/model.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { WORKSPACE_FILE_TREE_VIRTUAL_ROW_HEIGHT_PX } from "@/workspace-file-tree/constants.js";
import { getFileManagerLabel } from "@/workspace-file-tree/helpers.js";
import {
  readWorkspaceFileTreeViewState,
  workspaceFileTreeViewKey,
  writeWorkspaceFileTreeViewState,
} from "@/workspace-file-tree/expansionPersistence.js";
import { useInstalledFileTreeEditors } from "@/workspace-file-tree/useInstalledFileTreeEditors.js";
import { useWorkspaceOpenInEditorTarget } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import {
  resolveWorkspaceEditorSelection,
  resolveWorkspaceFileManagerEditor,
} from "@/lib/workspaceEditorSelection.js";
import { useWorkspaceFileTreeData } from "@/workspace-file-tree/useWorkspaceFileTreeData.js";
import { useWorkspaceFileTreeStickyFolders } from "@/workspace-file-tree/useWorkspaceFileTreeStickyFolders.js";
import {
  useWorkspaceFileSearchIndex,
  useWorkspaceFileSearchResults,
} from "@/workspace-file-tree/useWorkspaceFileSearchIndex.js";
import {
  WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY,
  WorkspaceFileTreeList,
} from "@/workspace-file-tree/WorkspaceFileTreeList.js";
import { WorkspaceFileTreeStickyFolders } from "@/workspace-file-tree/WorkspaceFileTreeStickyFolders.js";
import {
  createWorkspaceFileTreeRowsFromSearchEntries,
  getWorkspaceFileSearchDirectoryRevealPaths,
} from "@/workspace-file-tree/searchRows.js";
import type {
  WorkspaceFileTreeProps,
  WorkspaceFileTreeStickyFolderItem,
} from "@/workspace-file-tree/types.js";

function getWorkspaceFileTreeDirectoryLoadDepth(
  workspacePath: string,
  directoryPath: string,
): number {
  return getWorkspaceFileDirectoryChildDepth(workspacePath, directoryPath);
}

export function WorkspaceFileTree({
  workspacePath,
  workspaceName,
  workspaceIdentity,
  workspaceRemoteSessionId,
  revealPath,
  temporaryExternalDirectory = false,
  canOpenLocalFileManager = false,
  activePreviewPath,
  sessionChangedPaths,
  onClose,
  onOpenBrowserUrl,
  onOpenPreview,
}: WorkspaceFileTreeProps) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const { settings, update } = useSettings();
  const appearancePreferences = useMemo(
    () => normalizeAppearancePreferences(settings?.appearancePreferences),
    [settings?.appearancePreferences],
  );
  const showIgnoredFiles = appearancePreferences.showIgnoredFiles === true;
  const setShowIgnoredFiles = useCallback(
    (checked: boolean) => {
      const next = normalizeAppearancePreferences({
        ...appearancePreferences,
        showIgnoredFiles: checked,
      });
      const stored = stripThemeNotices(next);
      storeAppearancePreferences(stored);
      applyAppearancePreferences(stored);
      void update({ appearancePreferences: stored }).catch((error: unknown) =>
        logger.warn("[WorkspaceFileTree] could not save the ignored-file preference", error),
      );
    },
    [appearancePreferences, update],
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingActivePreviewRevealPathRef = useRef<string | null>(null);
  const pendingSearchDirectoryRevealPathRef = useRef<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [showChangedOnly, setShowChangedOnly] = useState(false);
  const sessionChangedPathSet = useMemo(() => {
    const normalize = (value: string) => value.replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/\/+$/u, "");
    const root = normalize(workspacePath);
    return new Set(
      (sessionChangedPaths ?? []).map((path) => {
        const relative = normalize(path);
        return relative.startsWith("/") || /^[A-Za-z]:\//u.test(relative) ? relative : `${root}/${relative}`;
      }),
    );
  }, [sessionChangedPaths, workspacePath]);
  const [showScrollBottomMask, setShowScrollBottomMask] = useState(false);
  const [hasScrollableFileTree, setHasScrollableFileTree] = useState(false);
  const modeScrollTopsRef = useRef<{ all: number; changed: number }>({ all: 0, changed: 0 });
  const workspaceViewKey = workspaceFileTreeViewKey(workspacePath, workspaceIdentity);
  const restoredViewKeyRef = useRef<string | null>(null);
  const pendingScrollRestoreRef = useRef<{ key: string; scrollTop: number } | null>(null);
  const pendingModeScrollRef = useRef<{ changedOnly: boolean; scrollTop: number } | null>(null);
  const userScrollIntentRef = useRef(false);
  const expandedPathsRef = useRef<ReadonlySet<string>>(new Set());
  const handleListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    if (node) {
      node.style.setProperty(
        WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY,
        `${scrollRef.current?.scrollTop ?? 0}px`,
      );
    }
  }, []);
  const treeData = useWorkspaceFileTreeData({
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId,
    enableWorkspaceFeatures: !temporaryExternalDirectory,
    showIgnoredFiles,
  });
  const { installedEditors } = useInstalledFileTreeEditors();
  const isRemoteWorkspaceFileTree = Boolean(workspaceRemoteSessionId || workspaceIdentity);
  const { remoteTarget } = useWorkspaceOpenInEditorTarget({
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId,
  });
  const availableEditors = useMemo(
    () =>
      isRemoteWorkspaceFileTree && !remoteTarget
        ? []
        : resolveWorkspaceEditorSelection({
            installedEditors,
            selectedEditorId: null,
            remoteTarget,
          }).availableEditors,
    [installedEditors, isRemoteWorkspaceFileTree, remoteTarget],
  );
  const wslFileManagerEditor = resolveWorkspaceFileManagerEditor(availableEditors, remoteTarget);
  const canOpenInFileManager =
    Boolean(wslFileManagerEditor) || (canOpenLocalFileManager && !isRemoteWorkspaceFileTree);
  const hasFileSearchQuery = fileSearchQuery.trim().length > 0;
  const searchIndex = useWorkspaceFileSearchIndex({
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId,
    enabled: hasFileSearchQuery,
    includeIgnored: showIgnoredFiles,
  });
  const {
    entries: searchIndexEntries,
    error: searchIndexError,
    loaded: searchIndexLoaded,
    loading: searchIndexLoading,
    refresh: refreshSearchIndex,
  } = searchIndex;
  const searchEntries = useWorkspaceFileSearchResults({
    entries: searchIndexEntries,
    query: fileSearchQuery,
    workspacePath,
  });
  const searchRows = useMemo(
    () => createWorkspaceFileTreeRowsFromSearchEntries(searchEntries),
    [searchEntries],
  );
  const visibleRows = useMemo(() => {
    if (hasFileSearchQuery) {
      return showChangedOnly
        ? searchRows.filter((row) => getWorkspaceFileGitStatus(treeData.gitStatusByPath, row.path))
        : searchRows;
    }
    return filterWorkspaceFileTreeRows({
      rows: treeData.rows,
      searchQuery: fileSearchQuery,
      changedOnly: showChangedOnly,
      statusByPath: treeData.gitStatusByPath,
    });
  }, [
    fileSearchQuery,
    hasFileSearchQuery,
    searchRows,
    showChangedOnly,
    treeData.gitStatusByPath,
    treeData.rows,
  ]);
  const rowVirtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => WORKSPACE_FILE_TREE_VIRTUAL_ROW_HEIGHT_PX,
    overscan: 12,
  });

  useEffect(() => {
    setSelectedPath(null);
    setFileSearchQuery("");
    setShowChangedOnly(false);
  }, [workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (!treeData.gitStatusAvailable) {
      setShowChangedOnly(false);
    }
  }, [treeData.gitStatusAvailable]);

  const rootLoading = treeData.loadingDirectoryPaths.has(workspacePath);
  const rootLoaded = treeData.loadedDirectoryPaths.has(workspacePath);
  const rootError = treeData.errorByDirectory.get(workspacePath) ?? null;
  const blockingRootError = getWorkspaceFileTreeBlockingRootError({
    rootLoaded,
    rootError,
  });
  const showInitialLoading = !rootLoaded && !blockingRootError;
  // The editor chunk loads in idle time once the tree's first listing is done (specs/editor-warm.md).
  useEffect(() => scheduleShellPreload(rootLoaded), [rootLoaded]);

  // Remember the expanded folders and scroll position of this workspace (row 2215). The restore
  // effect runs before the persist effect below, so a workspace change never overwrites the saved
  // state with the hook's first empty set.
  useEffect(() => {
    restoredViewKeyRef.current = null;
    userScrollIntentRef.current = false;
    pendingModeScrollRef.current = null;
    const stored = readWorkspaceFileTreeViewState(
      typeof window === "undefined" ? null : window.localStorage,
      workspacePath,
      workspaceIdentity,
    );
    pendingScrollRestoreRef.current =
      stored.scrollTop > 0 ? { key: workspaceViewKey, scrollTop: stored.scrollTop } : null;
    if (stored.expandedPaths.length > 0) {
      treeData.setExpandedPaths(new Set(stored.expandedPaths));
      // The children of a restored folder are lazy: load them so the folder really opens.
      const deepestFirst = [...stored.expandedPaths].sort((left, right) => left.length - right.length);
      void (async () => {
        for (const directoryPath of deepestFirst) {
          await treeData.loadDirectory(
            directoryPath,
            getWorkspaceFileTreeDirectoryLoadDepth(workspacePath, directoryPath),
          );
        }
      })();
    }
    restoredViewKeyRef.current = workspaceViewKey;
  }, [treeData.loadDirectory, treeData.setExpandedPaths, workspaceIdentity, workspacePath, workspaceViewKey]);

  expandedPathsRef.current = treeData.expandedPaths;
  const persistViewState = useCallback(
    (scrollTop: number) => {
      if (restoredViewKeyRef.current !== workspaceViewKey) return;
      // While a restored offset is still being reapplied, the live scroll position can still be the
      // layout's first frame (0). Save the offset the panel is about to restore instead, so a reload
      // that arrives mid-restore cannot overwrite the remembered position.
      const pending = pendingScrollRestoreRef.current;
      const value = pending?.key === workspaceViewKey ? pending.scrollTop : scrollTop;
      writeWorkspaceFileTreeViewState(
        typeof window === "undefined" ? null : window.localStorage,
        workspacePath,
        workspaceIdentity,
        { expandedPaths: [...expandedPathsRef.current], scrollTop: value },
      );
    },
    [workspaceIdentity, workspacePath, workspaceViewKey],
  );
  useEffect(() => {
    if (restoredViewKeyRef.current !== workspaceViewKey) return;
    persistViewState(scrollRef.current?.scrollTop ?? 0);
  }, [persistViewState, treeData.expandedPaths, workspaceViewKey]);

  // Restore the scroll offset once this workspace's listing is rendered. The list grows as restored
  // folders load, so reapply until the offset sticks instead of dropping it on a short first frame,
  // and keep the target until those folders have finished loading so a later layout pass cannot
  // reset it. A user scroll takes over immediately.
  useEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.key !== workspaceViewKey || pending.scrollTop <= 0) return;
    if (userScrollIntentRef.current || showChangedOnly) return;
    const node = scrollRef.current;
    if (!node || !rootLoaded || visibleRows.length === 0) return;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const apply = () => {
      timer = null;
      if (pendingScrollRestoreRef.current !== pending || userScrollIntentRef.current) return;
      // The tree can be mounted while its sidebar is closed; wait for it to be laid out.
      if (node.clientHeight === 0 || node.clientWidth === 0) {
        if (attempts < 600) {
          attempts += 1;
          timer = setTimeout(apply, 50);
        }
        return;
      }
      node.scrollTop = pending.scrollTop;
      const applied = node.scrollTop;
      const restored = Math.abs(applied - pending.scrollTop) <= 2;
      const settled = restored && treeData.loadingDirectoryPaths.size === 0;
      if (settled || attempts >= 600) {
        pendingScrollRestoreRef.current = null;
        // Remember the restored offset at once: a reload can arrive before the scroll debounce.
        persistViewState(applied);
        return;
      }
      attempts += 1;
      timer = setTimeout(apply, 50);
    };
    apply();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [
    persistViewState,
    rootLoaded,
    showChangedOnly,
    treeData.loadingDirectoryPaths,
    visibleRows.length,
    workspaceViewKey,
  ]);

  // A wheel, pointer, key or touch gesture inside the list means the user chose the position.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const onUserScrollIntent = () => {
      userScrollIntentRef.current = true;
      pendingScrollRestoreRef.current = null;
      pendingModeScrollRef.current = null;
    };
    node.addEventListener("wheel", onUserScrollIntent, { passive: true });
    node.addEventListener("pointerdown", onUserScrollIntent);
    node.addEventListener("keydown", onUserScrollIntent);
    node.addEventListener("touchstart", onUserScrollIntent, { passive: true });
    return () => {
      node.removeEventListener("wheel", onUserScrollIntent);
      node.removeEventListener("pointerdown", onUserScrollIntent);
      node.removeEventListener("keydown", onUserScrollIntent);
      node.removeEventListener("touchstart", onUserScrollIntent);
    };
  }, [workspaceViewKey]);

  // Each mode keeps its own offset, so All -> Changed -> All returns to where the user was. The
  // target is only applied for the mode switch that asked for it, never on every later row change.
  const handleModeChange = useCallback(
    (changedOnly: boolean) => {
      const node = scrollRef.current;
      const pending = pendingScrollRestoreRef.current;
      const currentMode = showChangedOnly ? "changed" : "all";
      const liveScrollTop = node?.scrollTop ?? 0;
      modeScrollTopsRef.current[currentMode] =
        currentMode === "all" && pending?.key === workspaceViewKey
          ? pending.scrollTop
          : liveScrollTop;
      pendingModeScrollRef.current = {
        changedOnly,
        scrollTop: modeScrollTopsRef.current[changedOnly ? "changed" : "all"] ?? 0,
      };
      setShowChangedOnly(changedOnly);
    },
    [showChangedOnly, workspaceViewKey],
  );
  useEffect(() => {
    const pending = pendingModeScrollRef.current;
    if (!pending || pending.changedOnly !== showChangedOnly) return;
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = pending.scrollTop;
    if (Math.abs(node.scrollTop - pending.scrollTop) <= 2) pendingModeScrollRef.current = null;
  }, [showChangedOnly, visibleRows.length]);

  // Save the offset after scrolling stops, not on every scroll event.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        persistViewState(node.scrollTop);
      }, 200);
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      if (timer) clearTimeout(timer);
      persistViewState(node.scrollTop);
    };
  }, [persistViewState]);

  const handleCollapseAll = useCallback(() => {
    treeData.setExpandedPaths(new Set());
  }, [treeData.setExpandedPaths]);
  const changedFileCount = useMemo(() => {
    let count = 0;
    for (const status of treeData.gitStatusByPath.values()) {
      if (status !== "ignored") count += 1;
    }
    return count;
  }, [treeData.gitStatusByPath]);

  const lastNonBlockingRootErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!rootLoaded || !rootError) {
      lastNonBlockingRootErrorRef.current = null;
      return;
    }
    const errorMessage = rootError.message;
    if (lastNonBlockingRootErrorRef.current === errorMessage) {
      return;
    }
    lastNonBlockingRootErrorRef.current = errorMessage;
    // When the root directory is already cache, update failure can only be used as a non-blocking tip; the blocking error page will hide the old file tree that is retained.
    toast(`${intl.formatMessage({ id: "workspaceFileTree.readFailed" })}: ${errorMessage}`);
  }, [intl, rootError, rootLoaded]);
  const gitStatusLabelByStatus = useMemo<Record<WorkspaceFileGitStatus, string>>(
    () => ({
      added: intl.formatMessage({ id: "git.kind.added" }),
      deleted: intl.formatMessage({ id: "git.kind.deleted" }),
      ignored: intl.formatMessage({
        id: "workspaceFileTree.gitStatus.ignored",
      }),
      modified: intl.formatMessage({ id: "git.kind.modified" }),
      renamed: intl.formatMessage({ id: "git.kind.renamed" }),
      untracked: intl.formatMessage({ id: "git.section.untracked" }),
    }),
    [intl],
  );
  const fileManagerLabel = getFileManagerLabel(intl);
  const fileContextMenuLabels = useMemo(
    () => ({
      addToChat: intl.formatMessage({ id: "workspaceFileTree.addToChat" }),
      copyAbsolutePath: intl.formatMessage({
        id: "fileActions.copyAbsolutePath",
      }),
      copyRelativePath: intl.formatMessage({
        id: "fileActions.copyRelativePath",
      }),
      open: intl.formatMessage({ id: "common.open" }),
      openInBrowser: intl.formatMessage({
        id: "workspaceFileTree.openInBrowser",
      }),
      openFailed: intl.formatMessage({ id: "workspaceFileTree.openFailed" }),
      openWith: intl.formatMessage({ id: "workspaceFileTree.openWith" }),
      reveal: fileManagerLabel,
    }),
    [fileManagerLabel, intl],
  );

  const scrollMaskStyle = useMemo<CSSProperties | undefined>(() => {
    if (!showScrollBottomMask) {
      return undefined;
    }
    return {
      WebkitMaskImage:
        "linear-gradient(to bottom, black 0px, black calc(100% - 32px), transparent 100%)",
      maskImage: "linear-gradient(to bottom, black 0px, black calc(100% - 32px), transparent 100%)",
      WebkitMaskRepeat: "no-repeat",
      maskRepeat: "no-repeat",
      WebkitMaskSize: "100% 100%",
      maskSize: "100% 100%",
    };
  }, [showScrollBottomMask]);
  const scrollContainerStyle = useMemo<CSSProperties>(
    () => ({ ...scrollMaskStyle, overflowAnchor: "none" }),
    [scrollMaskStyle],
  );

  useEffect(() => {
    const previewPath = revealPath?.trim() || activePreviewPath?.trim();
    if (!previewPath || !isWorkspaceFilePathInside(workspacePath, previewPath)) {
      return;
    }
    let disposed = false;
    const ancestorDirectories = getWorkspaceFileAncestorDirectories(workspacePath, previewPath);
    const directoryPathsToExpand = revealPath?.trim()
      ? [...ancestorDirectories, previewPath]
      : ancestorDirectories;
    pendingActivePreviewRevealPathRef.current = previewPath;
    setSelectedPath(previewPath);
    treeData.setExpandedPaths((current) => {
      const next = new Set(current);
      for (const directoryPath of directoryPathsToExpand) {
        next.add(directoryPath);
      }
      return next;
    });
    void (async () => {
      for (const [index, directoryPath] of directoryPathsToExpand.entries()) {
        if (disposed) {
          return;
        }
        await treeData.loadDirectory(directoryPath, index + 1);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [
    activePreviewPath,
    revealPath,
    treeData.loadDirectory,
    treeData.setExpandedPaths,
    workspacePath,
  ]);

  useEffect(() => {
    const previewPath = revealPath?.trim() || activePreviewPath?.trim();
    if (!previewPath || visibleRows.length === 0) {
      return;
    }
    if (
      !isWorkspaceFilePathInside(workspacePath, previewPath) ||
      !pendingActivePreviewRevealPathRef.current ||
      !areWorkspaceFilePathsEqual(pendingActivePreviewRevealPathRef.current, previewPath)
    ) {
      return;
    }
    const activeRowIndex = visibleRows.findIndex((row) =>
      areWorkspaceFilePathsEqual(row.path, previewPath),
    );
    if (activeRowIndex >= 0) {
      rowVirtualizer.scrollToIndex(activeRowIndex, { align: "auto" });
      pendingActivePreviewRevealPathRef.current = null;
    }
  }, [activePreviewPath, revealPath, rowVirtualizer, visibleRows, workspacePath]);

  useEffect(() => {
    const revealDirectoryPath = pendingSearchDirectoryRevealPathRef.current;
    if (!revealDirectoryPath || visibleRows.length === 0 || hasFileSearchQuery) {
      return;
    }
    const revealRowIndex = visibleRows.findIndex((row) =>
      areWorkspaceFilePathsEqual(row.path, revealDirectoryPath),
    );
    if (revealRowIndex >= 0) {
      rowVirtualizer.scrollToIndex(revealRowIndex, { align: "center" });
      pendingSearchDirectoryRevealPathRef.current = null;
    }
  }, [hasFileSearchQuery, rowVirtualizer, visibleRows]);

  useEffect(() => {
    const scrollNode = scrollRef.current;
    if (!scrollNode) {
      return;
    }
    const contentNode = scrollNode.firstElementChild;
    const updateScrollMask = () => {
      // virtualizer of scrollOffset Need to pass React Rendering, pulling the rotating line
      // mask It will be back.Native scroll Updated directly CSS The variable, synchronized with the browser rolling painting.
      listRef.current?.style.setProperty(
        WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY,
        `${scrollNode.scrollTop}px`,
      );
      const hasOverflow = scrollNode.scrollHeight > scrollNode.clientHeight + 1;
      const isAtBottom =
        scrollNode.scrollTop + scrollNode.clientHeight >= scrollNode.scrollHeight - 1;
      setHasScrollableFileTree(hasOverflow);
      setShowScrollBottomMask(hasOverflow && !isAtBottom);
    };

    // RAF-based debounce to coalesce resize events
    let rafId: number | null = null;
    let latestCallback = updateScrollMask;
    const debouncedUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        latestCallback();
      });
    };

    updateScrollMask();
    const resizeObserver = new ResizeObserver(() => {
      latestCallback = updateScrollMask;
      debouncedUpdate();
    });
    resizeObserver.observe(scrollNode);
    if (contentNode instanceof HTMLElement) {
      resizeObserver.observe(contentNode);
    }
    scrollNode.addEventListener("scroll", updateScrollMask, { passive: true });
    window.addEventListener("resize", debouncedUpdate);
    return () => {
      resizeObserver.disconnect();
      scrollNode.removeEventListener("scroll", updateScrollMask);
      window.removeEventListener("resize", debouncedUpdate);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [rootError, rootLoaded, rootLoading, visibleRows.length]);

  const handleRefresh = useCallback(() => {
    void treeData.refreshLoadedDirectories();
    if (hasFileSearchQuery) {
      refreshSearchIndex();
    }
  }, [hasFileSearchQuery, refreshSearchIndex, treeData]);
  const refreshInProgress =
    rootLoading || treeData.refreshingLoadedDirectories || searchIndexLoading;

  const handleOpenInFileManager = useCallback(async () => {
    if (!canOpenInFileManager) {
      return;
    }
    const result = wslFileManagerEditor
      ? await platform.openInEditor(wslFileManagerEditor.id, workspacePath, {
          pathKind: "directory",
          remoteTarget,
          workspaceIdentity,
        })
      : await platform.openInFileManager(workspacePath);
    if (!result.success) {
      logger.warn("[WorkspaceFileTree] opened workspace The path failed", {
        path: workspacePath,
        error: result.error ?? "unknown-error",
      });
      toast(intl.formatMessage({ id: "appHeader.openInFileManagerFailed" }));
    }
  }, [
    canOpenInFileManager,
    intl,
    platform,
    remoteTarget,
    workspaceIdentity,
    workspacePath,
    wslFileManagerEditor,
  ]);

  const handleCopyPath = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      logger.warn("[WorkspaceFileTree] copy workspace The path failed", {
        path: workspacePath,
        error: "clipboard-unavailable",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(workspacePath);
      logger.info("[WorkspaceFileTree] workspace The route is copied", {
        path: workspacePath,
      });
    } catch (error) {
      logger.warn("[WorkspaceFileTree] copy workspace The path failed", {
        path: workspacePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [workspacePath]);

  const handleToggleDirectory = useCallback(
    (row: WorkspaceFileTreeRow) => {
      if (row.type !== "directory") {
        return;
      }
      treeData.setExpandedPaths((current) => {
        const next = new Set(current);
        if (next.has(row.path)) {
          for (const path of row.compactedPaths ?? [row.path]) {
            next.delete(path);
          }
          return next;
        }
        next.add(row.path);
        return next;
      });
      if (!row.expanded) {
        // compact folders of row.depth It is the visual depth after compression, which cannot be used to write into the new charging nodes.
        // After using the physical path depth, flatten Stage again dismissed compact offset, The child content is not equal to the father’s catalogue.
        void treeData.loadDirectory(
          row.path,
          getWorkspaceFileTreeDirectoryLoadDepth(workspacePath, row.path),
        );
      }
    },
    [treeData, workspacePath],
  );
  const handleRevealSearchDirectory = useCallback(
    (row: WorkspaceFileTreeRow) => {
      if (row.type !== "directory") {
        return;
      }
      const directoryPathsToExpand = getWorkspaceFileSearchDirectoryRevealPaths({
        workspacePath,
        directoryPath: row.path,
      });
      if (directoryPathsToExpand.length === 0) {
        return;
      }
      pendingSearchDirectoryRevealPathRef.current = row.path;
      setSelectedPath(row.path);
      treeData.setExpandedPaths((current) => {
        const next = new Set(current);
        for (const directoryPath of directoryPathsToExpand) {
          next.add(directoryPath);
        }
        return next;
      });
      // The search results are listWorkspaceFiles The index, not to be expandedPaths to drive.
      // The directory clicks must first return to the tree, then gradually load the ancestral directory, the target directory will be visible and kept open in the lazy loaded tree.
      setFileSearchQuery("");
      void (async () => {
        for (const directoryPath of directoryPathsToExpand) {
          await treeData.loadDirectory(
            directoryPath,
            getWorkspaceFileTreeDirectoryLoadDepth(workspacePath, directoryPath),
          );
        }
      })();
    },
    [treeData, workspacePath],
  );
  const handleDirectoryAction = useCallback(
    (row: WorkspaceFileTreeRow) => {
      if (hasFileSearchQuery) {
        handleRevealSearchDirectory(row);
        return;
      }
      handleToggleDirectory(row);
    },
    [handleRevealSearchDirectory, handleToggleDirectory, hasFileSearchQuery],
  );
  const handleOpenPreview = useCallback(
    (row: WorkspaceFileTreeRow) => {
      if (row.type === "directory") {
        handleDirectoryAction(row);
        return;
      }
      if (
        isWorkspaceFileTreeDeletedFile(
          row,
          getWorkspaceFileGitStatus(treeData.gitStatusByPath, row.path),
        )
      ) {
        // The repair: deleted The document comes from Git The status is completed and does not match existing documents.
        // Even if there are other entrances in the future for direct calling pre-view, it is also necessary to stop opening at the bottom of the parent class.
        return;
      }
      const previewSource = createCodeViewerSourceForWorkspaceFile(row.path);
      // A text file opened from the tree opens in the editor (specs/file-editor.md).
      onOpenPreview?.(previewSource.type === "file" ? { ...previewSource, openMode: "edit" } : previewSource);
    },
    [handleDirectoryAction, onOpenPreview, treeData.gitStatusByPath],
  );
  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>, row: WorkspaceFileTreeRow) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleOpenPreview(row);
        return;
      }
      if (event.key === "ArrowRight" && row.type === "directory") {
        event.preventDefault();
        if (!row.expanded || hasFileSearchQuery) {
          handleDirectoryAction(row);
        }
        return;
      }
      if (event.key === "ArrowLeft" && row.type === "directory" && row.expanded) {
        event.preventDefault();
        handleToggleDirectory(row);
      }
    },
    [handleDirectoryAction, handleOpenPreview, handleToggleDirectory, hasFileSearchQuery],
  );

  const hasActiveFileTreeFilter = fileSearchQuery.trim().length > 0 || showChangedOnly;
  const virtualItems = rowVirtualizer.getVirtualItems();
  const scrollOffset = rowVirtualizer.scrollOffset ?? 0;
  const stickyFolderItems = useWorkspaceFileTreeStickyFolders({
    rows: visibleRows,
    virtualItems,
    scrollDirection: rowVirtualizer.scrollDirection,
    scrollOffset,
    enabled: hasScrollableFileTree && !hasFileSearchQuery,
  });
  const handleRevealStickyFolderRow = useCallback(
    (item: WorkspaceFileTreeStickyFolderItem) =>
      rowVirtualizer.scrollToIndex(item.index, { align: "start" }),
    [rowVirtualizer],
  );
  // The default conversation workspace is the "No project" pseudo-project; its folder name
  // ("default") is an internal detail (specs/sidebar-organization.md).
  const isNoProjectWorkspace = useOptionalTabStore((state) =>
    Boolean(
      !workspaceIdentity?.trim() &&
        state.tabs.some(
          (tab) =>
            isWorkspaceTab(tab) &&
            tab.workspacePurpose === "conversation" &&
            tab.workspacePath === workspacePath,
        ),
    ),
  );
  const workspaceTitle =
    (isNoProjectWorkspace
      ? intl.formatMessage({ id: "workspaceSidebar.conversationsSection" })
      : undefined) ||
    workspaceName?.trim() ||
    getPathLeaf(workspacePath) ||
    intl.formatMessage({ id: "workspaceFileTree.title" });
  const editorState = {
    canOpenLocalFileManager,
    installedEditors: availableEditors,
    isRemoteWorkspaceFileTree,
    remoteTarget,
  };

  return (
    <section
      className="flex h-full min-h-0 flex-col text-foreground"
      data-testid={TID_WORKSPACE_FILE_TREE_PANEL}
      data-workspace-path={workspacePath}
    >
      {/* Aligns cleanly with the adjacent 40px (h-10) editor tab strip hairline in Code mode. */}
      <div className="flex h-10 shrink-0 items-center border-b border-border px-2">
        <Button
          type="button"
          variant="ghost"
          size="default"
          className="w-full justify-start gap-2 rounded-lg px-2 text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
          onClick={onClose}
        >
          <ArrowLeft className="size-4 shrink-0" />
          <span className="min-w-0 truncate">
            {intl.formatMessage({ id: "workspaceFileTree.backToTasks" })}
          </span>
        </Button>
      </div>
      <div className="flex shrink-0 items-center px-2.5 pb-2 pt-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
          <Input
            type="text"
            size="default"
            value={fileSearchQuery}
            className="h-7 pl-7 pr-7 placeholder:text-foreground-subtlest focus-visible:bg-input-focused"
            placeholder={intl.formatMessage({
              id: "workspaceFileTree.searchPlaceholder",
            })}
            aria-label={intl.formatMessage({
              id: "workspaceFileTree.searchLabel",
            })}
            onChange={(event) => setFileSearchQuery(event.currentTarget.value)}
          />
          {fileSearchQuery.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="absolute right-1 top-1/2 -translate-y-1/2 text-foreground-subtlest hover:bg-surface-hover hover:text-foreground"
              aria-label={intl.formatMessage({
                id: "workspaceFileTree.clearSearch",
              })}
              title={intl.formatMessage({
                id: "workspaceFileTree.clearSearch",
              })}
              onClick={() => setFileSearchQuery("")}
            >
              <X className="size-3" />
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 px-2 pb-2">
        <div className="group/repo-header flex items-center">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <h3
              className="min-w-0 truncate py-1 pr-0.5 pl-2.5 text-ui-base font-medium text-foreground"
              title={workspaceTitle}
            >
              {workspaceTitle}
            </h3>
          </div>
          <div className="flex w-0 shrink-0 items-center overflow-hidden opacity-0 transition-opacity group-hover/repo-header:w-auto group-hover/repo-header:overflow-visible group-hover/repo-header:opacity-100 group-focus-within/repo-header:w-auto group-focus-within/repo-header:overflow-visible group-focus-within/repo-header:opacity-100">
            <ControlHintTooltip title={intl.formatMessage({ id: "workspaceFileTree.collapseAll" })}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="workspace-file-tree-collapse-all"
                className="text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                aria-label={intl.formatMessage({ id: "workspaceFileTree.collapseAll" })}
                onClick={handleCollapseAll}
              >
                <ChevronsDownUpIcon className="size-3.5" />
              </Button>
            </ControlHintTooltip>
            <ControlHintTooltip title={intl.formatMessage({ id: "workspaceFileTree.refresh" })}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid={TID_WORKSPACE_FILE_TREE_REFRESH_BUTTON}
                className="text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                aria-label={intl.formatMessage({ id: "workspaceFileTree.refresh" })}
                disabled={treeData.refreshingLoadedDirectories}
                onClick={handleRefresh}
              >
                <RefreshCw className={cn("size-3.5", refreshInProgress && "animate-spin")} />
              </Button>
            </ControlHintTooltip>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                aria-label={intl.formatMessage({ id: "common.more" })}
                title={intl.formatMessage({ id: "common.more" })}
              >
                <Ellipsis className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuItem
                disabled={!canOpenInFileManager}
                onSelect={() => void handleOpenInFileManager()}
              >
                <FolderOpen className="size-4" />
                {fileManagerLabel}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleCopyPath()}>
                <Copy className="size-4" />
                {intl.formatMessage({ id: "appHeader.copyPath" })}
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                checked={showIgnoredFiles}
                data-testid="workspace-file-tree-show-ignored"
                title={intl.formatMessage({ id: "workspaceFileTree.showIgnoredDescription" })}
                onCheckedChange={(checked) => setShowIgnoredFiles(checked === true)}
              >
                {intl.formatMessage({ id: "workspaceFileTree.showIgnored" })}
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {treeData.gitStatusAvailable ? (
          <div className="flex items-center px-1.5">
            <SegmentedControl
              value={showChangedOnly ? "changed" : "all"}
              onValueChange={(next) => handleModeChange(next === "changed")}
              label={intl.formatMessage({ id: "workspaceFileTree.modeLabel" })}
              options={[
                {
                  value: "all",
                  label: intl.formatMessage({ id: "workspaceFileTree.modeAll" }),
                  testId: "workspace-file-tree-mode-all",
                },
                {
                  value: "changed",
                  label: intl.formatMessage({ id: "workspaceFileTree.modeChangedCount" }, { count: changedFileCount }),
                  testId: "workspace-file-tree-mode-changed",
                },
              ]}
            />
          </div>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          data-testid="workspace-file-tree-scroll"
          className="h-full min-h-0 overflow-auto px-2"
          style={scrollContainerStyle}
        >
          <WorkspaceFileTreeStickyFolders
            items={stickyFolderItems}
            selectedPath={selectedPath}
            gitStatusByPath={treeData.gitStatusByPath}
            ignoredPathSet={treeData.ignoredPathSet}
            gitStatusLabelByStatus={gitStatusLabelByStatus}
            contextMenuLabels={fileContextMenuLabels}
            editorState={editorState}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            onSelect={setSelectedPath}
            onToggleDirectory={handleToggleDirectory}
            onRevealRow={handleRevealStickyFolderRow}
            onOpenPreview={handleOpenPreview}
            onOpenBrowserUrl={onOpenBrowserUrl}
            onKeyDown={handleRowKeyDown}
          />
          <WorkspaceFileTreeList
            rootError={hasFileSearchQuery ? searchIndexError : blockingRootError}
            showInitialLoading={
              showInitialLoading || (hasFileSearchQuery && searchIndexLoading && !searchIndexLoaded)
            }
            rows={visibleRows}
            virtualItems={virtualItems}
            listRef={handleListRef}
            stickyFolderCount={stickyFolderItems.length}
            totalSize={rowVirtualizer.getTotalSize()}
            emptyTitle={intl.formatMessage({
              id: hasActiveFileTreeFilter
                ? "workspaceFileTree.noResults"
                : "workspaceFileTree.empty",
            })}
            workspaceTitle={workspaceTitle}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            selectedPath={selectedPath}
            gitStatusByPath={treeData.gitStatusByPath}
            gitLineCountsByPath={treeData.gitLineCountsByPath}
            showLineCounts={showChangedOnly}
            ignoredPathSet={treeData.ignoredPathSet}
            gitStatusLabelByStatus={gitStatusLabelByStatus}
            contextMenuLabels={fileContextMenuLabels}
            editorState={editorState}
            sessionChangedPathSet={sessionChangedPathSet}
            onSelect={setSelectedPath}
            onToggleDirectory={handleDirectoryAction}
            onOpenPreview={handleOpenPreview}
            onOpenBrowserUrl={onOpenBrowserUrl}
            onKeyDown={handleRowKeyDown}
          />
        </div>
      </div>
    </section>
  );
}

function getWorkspaceFileTreeBlockingRootError({
  rootLoaded,
  rootError,
}: {
  rootLoaded: boolean;
  rootError: Error | null;
}) {
  return rootLoaded ? null : rootError;
}
