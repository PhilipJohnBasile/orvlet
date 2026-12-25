import { LfsPointerCard } from "@/lfs/LfsPointerCard.js";
import { parseLfsPointer } from "@/lfs/lfsPointer.js";
import { JsonlDraftPreview, isJsonlFileName } from "./JsonlDraftPreview.js";
import { SoundProjectDraftPreview, isSoundProjectPath } from "./SoundProjectDraftPreview.js";
import { EditableScenePanel } from "./EditableScenePanel.js";
/* oxlint-disable eslint(max-lines) -- One editor surface: loading, the toolbar, the CodeMirror view, save with its conflict prompt. */
// Editing files in the Files pane (specs/file-editor.md). The Host that owns the workspace reads and
// saves the file (`readWorkspaceTextFile` / `writeWorkspaceTextFile` with the content hash as
// precondition); this component owns only the draft in the renderer's draft store. The text itself
// is edited in a CodeMirror view (`CodeEditorView`), which reports every change to the draft store.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { IFileService, IGitService } from "@orvlet/services";
import {
  changedDefinitionHints,
  describeNextEditSymbols,
  type GitDiffResult,
  type WorkspaceTextFileVersion,
} from "@orvlet/shared";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  EllipsisIcon,
  FileDiffIcon,
  LoaderIcon,
  RotateCcwIcon,
  SaveIcon,
  PinIcon,
  UsersIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import {
  applyLineEnding,
  detectIndentUnit,
  isDraftDirty,
  useFileEditorDraftStore,
} from "@/lib/fileEditor.js";
import { createDebugInspector } from "./codemirror/debugInspector.js";
import { treeSitterLanguageForFileName } from "./codemirror/treeSitterLanguages.js";
import { createContextPinId, type ContextPin } from "@/composer-pins/contextPins.js";
import { useContextPinStore } from "@/composer-pins/contextPinStore.js";
import { resolveSymbolInWorker } from "@/composer-pins/resolveSymbolWorker.js";
import { indentUnitForSetting, useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import { logger } from "@/logger.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { requestTextAddToChat } from "@/lib/textAddToChat.js";
import {
  resolvePromptSuggestionSettings,
  routeVisibleEditorPrompt,
} from "@/v4/composer/promptSuggestions.js";
import { resolveTheme } from "@/useTheme.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { FOLDER_TRUST_CHANGED_EVENT, useFolderTrust } from "@/hooks/useFolderTrust.js";
import {
  CodeEditorView,
  type CodeEditorHandle,
  type CompletionStatus,
  type LanguageServerStatus,
} from "./CodeEditorView.js";
import { confirmInlineCompletionConsent } from "./inlineCompletionConsent.js";
import {
  CompletionStatusChip,
  LanguageServerStatusChip,
  LanguageServerTrustBanner,
} from "./LanguageServerStatusChip.js";
import { useEditorLanguageServer } from "./useEditorLanguageServer.js";
import { isSvgFileName, SvgDraftPreview } from "./SvgDraftPreview.js";
import { isMarkdownFileName, MarkdownDraftPreview } from "./MarkdownDraftPreview.js";
import { isTexFileName } from "@orvlet/shared";
import { SelectionFilterAction, type SelectionFilterHandle } from "./SelectionFilterAction.js";
import {
  InlinePromptEditAction,
  type InlineEditGenerate,
  type InlinePromptEditHandle,
} from "./InlinePromptEditAction.js";
import {
  INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS,
  INLINE_PROMPT_EDIT_QUERY_SOURCE,
  INLINE_PROMPT_EDIT_TIMEOUT_MS,
} from "./inlinePromptEdit.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import {
  selectFileDebugMarks,
  toDebugWorkspace,
  useDebugWorkbenchSnapshot,
} from "@/run-debug/useRunDebug.js";
import { EditorClipsAction, type EditorClipsHandle } from "./EditorClipsAction.js";
import { currentGhost } from "./codemirror/ghostText.js";
import { currentEditSuggestion } from "./codemirror/editSuggestions.js";
import type { NextEditHintSource } from "./codemirror/nextEditHint.js";
import { nextEditLabelAt, nextEditWorkspaceKey, useNextEditStore } from "./nextEditStore.js";
import { recordCheckedEdit } from "./editFlowStore.js";
import { useEditFlowExternalFileWatch } from "./useEditFlowExternalFileWatch.js";
import { guestTouchedFileKey, useCollabCoeditStore } from "@/collab/coedit/collabCoeditStore.js";
import { sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import { createInlineNextActionSource } from "./inlineNextActionSource.js";
import { EditFlowPanel } from "./EditFlowPanel.js";
import { AgentWorkingSetPanel } from "./AgentWorkingSetPanel.js";
import { useAgentHunkReviewStore } from "./agentHunkReview.js";
import { saveModeLabels } from "./editorSaveMode.js";
import { TexPdfPane } from "./TexPdfPane.js";
import { useTexLivePreview } from "./useTexLivePreview.js";
import { useEditorAutoSave } from "./useEditorAutoSave.js";
import { agentPresenceConnectionTarget, useAgentPresence } from "./useAgentPresence.js";
import { useAgentEditFlowTracking } from "./useAgentEditFlowTracking.js";
import { AGENT_HUNK_EXTERNAL_GRACE_MS, useAgentHunkReview } from "./useAgentHunkReview.js";
import { useAgentHunkDiskWatch } from "./useAgentHunkDiskWatch.js";
import { AgentHunkReviewBar } from "./AgentHunkReviewBar.js";
import { AgentPresenceChip } from "./AgentPresenceChip.js";
import { useFileCoedit } from "@/collab/coedit/useFileCoedit.js";
import { ViewportPromptSuggestion } from "./ViewportPromptSuggestion.js";
import {
  EditorStatusBar,
  INITIAL_EDITOR_CURSOR,
  type EditorCursorInfo,
} from "./EditorStatusBar.js";
import { SymbolOutlineBar } from "./SymbolOutlineBar.js";
import { EditorDiffPanel } from "./EditorDiffPanel.js";
import {
  EMPTY_DIAGNOSTIC_SUMMARY,
  type DiagnosticSummary,
} from "./codemirror/lsp/diagnostics.js";
import { languageDisplayNameForFile } from "./codemirror/symbolOutline.js";

/** Session-scoped workspace keys where the user dismissed the untrusted-folder banner. */
const dismissedTrustWorkspaces = new Set<string>();

type FileEditorService = Pick<
  IFileService,
  | "readWorkspaceTextFile"
  | "writeWorkspaceTextFile"
  | "runWorkspaceTextFilter"
  | "cancelWorkspaceTextFilter"
> &
  Partial<Pick<IFileService, "readMediaPreview" | "compileWorkspaceTex" | "cancelWorkspaceTexCompile">>;

type Conflict = { current: { version: WorkspaceTextFileVersion; content?: string } | null };

const FOCUS_RECHECK_MS = 2_000;

function isMod(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey;
}

export function FileEditor({
  fileService,
  gitService,
  workspaceRoot,
  workspaceIdentity,
  onOpenFilterOutput,
  path,
  fileName,
  draftKey,
  onDone,
  onClose,
  onSaved,
  remoteSessionId,
  taskId,
  onOpenFile,
  revealLine,
  headerLeading,
  extraMenuItems,
}: {
  /** Scrolls to this line (and optional column) once per request id (stack frame, test failure, go to definition). */
  revealLine?: { line: number; column?: number; requestId: string } | null;
  /** Compact path breadcrumb rendered on the leading side of the single editor bar. */
  headerLeading?: ReactNode;
  /** Document actions contributed by the surrounding PreviewPane into the unified More menu. */
  extraMenuItems?: ReactNode;
  fileService: FileEditorService;
  /** The workspace's git service, for the uncommitted-line and blame gutters, and File/Diff (row 2558). */
  gitService?: Pick<IGitService, "getDiffHunks" | "getBlame" | "getDiff"> | null;
  workspaceRoot: string;
  workspaceIdentity?: string;
  onOpenFilterOutput?: (output: string) => void;
  path: string;
  fileName: string;
  draftKey: string;
  /** Back to the viewer; absent when the editor is the only view. */
  onDone?: () => void;
  /** Closes the editor's tab (Vim `:q`). */
  onClose?: () => void;
  /** The text that was saved (editor form), so the viewer can show it. */
  onSaved?: (text: string) => void;
  /** The workspace's remote session, when it is a remote workspace. */
  remoteSessionId?: string;
  /** The task the side pane belongs to ("Fix with agent" sends to it). */
  taskId?: string | null;
  /** Opens another file of the workspace at a line and optional column (go to definition, references). */
  onOpenFile?: (path: string, line: number, column?: number) => void;
}) {
  useEffect(() => { useFileEditorDraftStore.getState().viewed(draftKey); }, [draftKey]);
  const draft = useFileEditorDraftStore((state) => state.drafts[draftKey]);
  // A file that is only a Git LFS pointer shows a card instead of the pointer text (specs/git-lfs-pointer-card.md).
  const lfsPointer = useMemo(() => parseLfsPointer(draft?.baseText), [draft?.baseText]);
  const dirty = isDraftDirty(draft);
  // File/Diff for a file the session changed (row 2558): the diff is read from the workspace's own
  // Git service, so a remote workspace reads it through its remote Host.
  const [viewMode, setViewMode] = useState<"file" | "diff">("file");
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [diffRefreshKey, setDiffRefreshKey] = useState(0);
  const canShowDiff = Boolean(gitService?.getDiff);
  useEffect(() => {
    if (viewMode !== "diff" || !gitService?.getDiff) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError("");
    gitService
      .getDiff({
        workspacePath: workspaceRoot,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path,
      })
      .then((result) => {
        if (!cancelled) setDiffResult(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDiffError(getErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [diffRefreshKey, gitService, path, viewMode, workspaceIdentity, workspaceRoot]);
  useEffect(() => {
    if (!canShowDiff && viewMode === "diff") setViewMode("file");
  }, [canShowDiff, viewMode]);
  const confirm = useConfirmDialog();
  const { intl } = useOrvletIntl();
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const theme = useOrvletStore((state) => state.theme);
  const editorSettings = useFileEditorSettings((state) => state.settings);
  const updateEditorSettings = useFileEditorSettings((state) => state.update);
  const { settings: appSettings } = useSettings();
  const viewportPromptSuggestionsEnabled = resolvePromptSuggestionSettings(
    appSettings?.promptSuggestions,
  ).projectFiles;
  const [loading, setLoading] = useState(!draft);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [composing, setComposing] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [cursor, setCursor] = useState<EditorCursorInfo>(INITIAL_EDITOR_CURSOR);
  const [diagnostics, setDiagnostics] = useState<DiagnosticSummary>(EMPTY_DIAGNOSTIC_SUMMARY);
  const [symbolOutlineOpen, setSymbolOutlineOpen] = useState(false);
  const [vimMode, setVimMode] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareDiffStyle, setCompareDiffStyle] = useState<"unified" | "split">("unified");
  const editorRef = useRef<CodeEditorHandle | null>(null);
  const selectionFilterRef = useRef<SelectionFilterHandle | null>(null);
  const clipsRef = useRef<EditorClipsHandle | null>(null);
  const activeDraftKeyRef = useRef(draftKey);
  activeDraftKeyRef.current = draftKey;
  const inFlightSavesRef = useRef<Set<string>>(new Set());
  const lastCheckRef = useRef(0);
  const generationRef = useRef(0);
  const fontSizePx = codePreviewSettings.fontSizePx;
  const resolvedTheme = resolveTheme(theme) === "light" ? "light" : "dark";
  const languageLabel = useMemo(() => languageDisplayNameForFile(fileName), [fileName]);
  const indentUnit = useMemo(
    () => indentUnitForSetting(editorSettings.indentStyle, detectIndentUnit(draft?.baseText ?? "")),
    [draft?.baseText, editorSettings.indentStyle],
  );
  const [languageServerStatus, setLanguageServerStatus] = useState<LanguageServerStatus | null>(
    null,
  );
  const workspaceTrustKey = workspaceIdentity?.trim() || workspaceRoot;
  const [trustBannerDismissed, setTrustBannerDismissed] = useState(() =>
    dismissedTrustWorkspaces.has(workspaceTrustKey),
  );
  useEffect(() => {
    setTrustBannerDismissed(dismissedTrustWorkspaces.has(workspaceTrustKey));
  }, [workspaceTrustKey]);
  const dismissTrustBanner = useCallback(() => {
    dismissedTrustWorkspaces.add(workspaceTrustKey);
    setTrustBannerDismissed(true);
  }, [workspaceTrustKey]);
  const [completionStatus, setCompletionStatus] = useState<CompletionStatus | null>(null);
  const allowInlineCompletions = useCallback(
    () => confirmInlineCompletionConsent({ status: completionStatus, fileName, confirm }),
    [completionStatus, confirm, fileName],
  );
  const [languageServerRetryKey, setLanguageServerRetryKey] = useState(0);
  const [viewportSuggestion, setViewportSuggestion] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const [dismissedViewportSuggestion, setDismissedViewportSuggestion] = useState<string | null>(
    null,
  );
  const viewportSuggestionKey = `${workspaceIdentity?.trim() || workspaceRoot}\0${draftKey}`;
  const folderTrust = useFolderTrust({
    workspacePath: workspaceRoot,
    workspaceIdentity: workspaceIdentity ?? null,
    remoteSessionId: remoteSessionId ?? null,
  });
  // A trust decision made anywhere in this window tries the language server again.
  useEffect(() => {
    const retry = () => setLanguageServerRetryKey((value) => value + 1);
    window.addEventListener(FOLDER_TRUST_CHANGED_EVENT, retry);
    return () => window.removeEventListener(FOLDER_TRUST_CHANGED_EVENT, retry);
  }, []);
  const trustFolder = useCallback(() => {
    dismissedTrustWorkspaces.delete(workspaceTrustKey);
    setTrustBannerDismissed(false);
    void folderTrust
      .decide("trusted", "prompt")
      .catch((error: unknown) =>
        setStatus({ tone: "error", text: `Could not trust the folder: ${getErrorMessage(error)}` }),
      );
  }, [folderTrust, workspaceTrustKey]);
  const [svgPreview, setSvgPreview] = useState(true);
  const isSvg = isSvgFileName(fileName);
  const isMarkdown = isMarkdownFileName(fileName);
  const [markdownPreview, setMarkdownPreview] = useState(true);
  // Row 1792: a standalone .tex file shows a live-compiled PDF beside its source.
  const isTex = isTexFileName(fileName);
  const [texPreviewOpen, setTexPreviewOpen] = useState(true);
  const texPreview = useTexLivePreview({
    enabled: isTex && texPreviewOpen && Boolean(draft),
    fileService,
    workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    path,
    text: draft?.text ?? "",
  });
  const servicesResolution = useWorkspaceServicesResolution(
    workspaceRoot,
    remoteSessionId,
    workspaceIdentity,
  );
  const languageServer = useEditorLanguageServer({
    workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    isRemote: servicesResolution.isRemoteTarget,
    languageServerService: servicesResolution.services.languageServerService,
    fileService,
    agentService: servicesResolution.services.orvletAgentService ?? null,
    taskId: taskId ?? null,
    confirm,
    ...(onOpenFile ? { onOpenFile } : {}),
  });
  const blameLabels = useMemo(
    () => ({ notCommitted: intl.formatMessage({ id: "codeViewer.blame.notCommitted" }) }),
    [intl],
  );
  // Edit with model (specs/inline-prompt-editing.md): the workspace's default model, through its agent.
  const inlineEditRef = useRef<InlinePromptEditHandle>(null);
  const modelRead = useModelSelectionServiceView(
    servicesResolution.services.modelSelectionService ?? null,
  );
  const inlineEditSelection =
    modelRead.state.status === "ready" ? modelRead.state.view.preferredSelection : undefined;
  const inlineEditAgent = servicesResolution.services.orvletAgentService ?? null;
  const inlineEditGenerate = useMemo<InlineEditGenerate | null>(() => {
    if (!inlineEditAgent || !inlineEditSelection) return null;
    return async (messages, signal, onDelta) => {
      // The renderer never passes an AbortSignal over RPC: Stop cancels by operationId, and the
      // streamed text arrives on the service's dynamic event (specs/inline-prompt-editing.md).
      const operationId = crypto.randomUUID();
      const target = {
        workspacePath: workspaceRoot,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      };
      const subscription = inlineEditAgent.onDynamicWorkspaceTextDelta({ operationId })(onDelta);
      const cancel = () =>
        void inlineEditAgent.cancelWorkspaceText({ ...target, operationId }).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const result = await inlineEditAgent.generateWorkspaceText({
          ...target,
          selection: inlineEditSelection,
          messages,
          querySource: INLINE_PROMPT_EDIT_QUERY_SOURCE,
          maxOutputTokens: INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS,
          requestTimeoutMs: INLINE_PROMPT_EDIT_TIMEOUT_MS,
          operationId,
          streamDeltas: true,
        });
        return result.text;
      } finally {
        signal.removeEventListener("abort", cancel);
        subscription.dispose();
      }
    };
  }, [inlineEditAgent, inlineEditSelection, remoteSessionId, workspaceIdentity, workspaceRoot]);
  // Breakpoint gutter (specs/debug-workbench.md): local workspaces only; the Host owns the breakpoints.
  const debugService = servicesResolution.isRemoteTarget
    ? null
    : (servicesResolution.services.debugWorkbenchService ?? null);
  const debugTarget = useMemo(
    () =>
      debugService
        ? { workspacePath: workspaceRoot, workspaceIdentity: workspaceIdentity ?? null }
        : null,
    [debugService, workspaceRoot, workspaceIdentity],
  );
  const debugSnapshot = useDebugWorkbenchSnapshot(debugService, debugTarget);
  const debugMarksKey = JSON.stringify(selectFileDebugMarks(debugSnapshot, path));
  const debugMarks = useMemo(() => {
    if (!debugService || !debugTarget) return null;
    const marks = JSON.parse(debugMarksKey) as ReturnType<typeof selectFileDebugMarks>;
    const paused = debugSnapshot?.session?.state === "stopped" ? debugSnapshot.session : null;
    const workspace = toDebugWorkspace(debugTarget);
    const inspector = paused ? createDebugInspector(debugService, workspace, paused) : null;
    return {
      ...marks,
      inspector,
      onToggle: (line: number) => {
        void debugService
          .toggleBreakpoint({ workspace: toDebugWorkspace(debugTarget), path, line })
          .catch((error: unknown) =>
            setStatus({
              tone: "error",
              text: `Could not change the breakpoint: ${getErrorMessage(error)}`,
            }),
          );
      },
    };
  }, [debugService, debugTarget, debugMarksKey, debugSnapshot?.session, path]);

  // Pin the declaration at the cursor to prompt context (specs/composer-context-pins.md, row 1169).
  // The declaration is resolved from a real Tree-sitter parse now, and again from the current text
  // before every send, so its bounds follow edits.
  const pinSymbolToPromptContext = useCallback(async () => {
    const languageId = treeSitterLanguageForFileName(path);
    if (!languageId) {
      setStatus({ tone: "info", text: intl.formatMessage({ id: "fileEditor.pinSymbolUnsupported" }) });
      return;
    }
    const text = editorRef.current?.getText() ?? draft?.text ?? "";
    const offset = editorRef.current?.getSelection().start ?? 0;
    const row = text.slice(0, offset).split("\n").length - 1;
    try {
      const boundary = await resolveSymbolInWorker({ languageId, text, row });
      if (!boundary) {
        setStatus({ tone: "info", text: intl.formatMessage({ id: "fileEditor.pinSymbolMissing" }) });
        return;
      }
      const pin: ContextPin = {
        id: createContextPinId(),
        kind: "symbol",
        path,
        name: boundary.name,
        declarationKind: boundary.kind,
        fromLine: boundary.fromRow + 1,
        toLine: boundary.toRow + 1,
      };
      const workspaceKey = workspaceIdentity?.trim() || workspaceRoot;
      useContextPinStore.getState().add(workspaceRoot, workspaceKey, pin);
      setStatus({
        tone: "info",
        text: intl.formatMessage({ id: "fileEditor.pinSymbolDone" }, { kind: boundary.kind, name: boundary.name }),
      });
    } catch (error) {
      setStatus({ tone: "error", text: intl.formatMessage({ id: "fileEditor.pinSymbolFailed" }, { error: getErrorMessage(error) }) });
    }
  }, [draft?.text, intl, path, workspaceIdentity, workspaceRoot]);

  // Where running tasks' agents and subagents are working in this file (specs/ghost-caret-indicators.md).
  // Co-editing this file with the sharing-session guest (specs/collab-coediting.md).
  const coedit = useFileCoedit({
    path,
    fileName,
    workspaceKey: nextEditWorkspaceKey(workspaceRoot, workspaceIdentity),
    isRemote: servicesResolution.isRemoteTarget,
    checkService: servicesResolution.isRemoteTarget
      ? null
      : (servicesResolution.services.editorCompletionService ?? null),
    workspacePath: workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    snapshot: () => ({
      text: editorRef.current?.getText() ?? "",
      version: useFileEditorDraftStore.getState().drafts[draftKey]?.version.sha256 ?? "",
    }),
  });
  const coeditSession = coedit.session;
  const coeditRecheck = coedit.recheck;
  const coeditBinding = useMemo(
    () =>
      coeditSession
        ? {
            text: coeditSession.peer.text,
            awareness: coeditSession.peer.awareness,
            undoManager: coeditSession.undoManager,
          }
        : null,
    [coeditSession],
  );
  const agentPresences = useAgentPresence({
    ...agentPresenceConnectionTarget(servicesResolution),
    workspacePath: workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    filePath: path,
  });

  // Next-edit locations across dependent files (specs/next-edit-suggestions.md): local projects only.
  const isRemoteWorkspace = servicesResolution.isRemoteTarget;
  const codeMapService = isRemoteWorkspace
    ? null
    : (servicesResolution.services.codeMapService ?? null);
  const flowCompletionService = isRemoteWorkspace
    ? null
    : (servicesResolution.services.editorCompletionService ?? null);
  const nextEditKey = nextEditWorkspaceKey(workspaceRoot, workspaceIdentity);
  const recordExternalEditFlowText = useEditFlowExternalFileWatch({
    enabled: Boolean(draft) && !isRemoteWorkspace,
    workspaceKey: nextEditKey,
    workspacePath: workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    path,
    draftKey,
    fileService,
    completionService: flowCompletionService,
    fileWatcherService: isRemoteWorkspace ? null : servicesResolution.services.fileWatcherService,
  });
  useAgentEditFlowTracking({
    agentService: isRemoteWorkspace ? null : agentPresenceConnectionTarget(servicesResolution).agentService,
    fileService: isRemoteWorkspace ? null : fileService,
    completionService: flowCompletionService,
    workspaceKey: nextEditKey,
    workspacePath: workspaceRoot,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const canOpenFiles = Boolean(onOpenFile);
  const nextEditSource = useMemo<NextEditHintSource | null>(
    () =>
      canOpenFiles
        ? {
            label: (line) =>
              nextEditLabelAt(useNextEditStore.getState().entries[nextEditKey], path, line),
            anchorLine: () => {
              const anchor = useNextEditStore.getState().entries[nextEditKey]?.anchor;
              return anchor?.path === path ? anchor.line : null;
            },
            moveAnchor: (line) => useNextEditStore.getState().moveAnchor(nextEditKey, path, line),
            go: () => {
              const location = useNextEditStore.getState().take(nextEditKey);
              if (location) onOpenFileRef.current?.(location.absolutePath, location.line);
            },
            dismiss: () => useNextEditStore.getState().clear(nextEditKey),
            subscribe: (listener) => useNextEditStore.subscribe(listener),
            blocked: (state) => {
              const ghost = currentGhost(state);
              return Boolean(ghost.suggestion || ghost.hint || currentEditSuggestion(state));
            },
          }
        : null,
    [canOpenFiles, nextEditKey, path],
  );
  const nextActionSource = useMemo(
    () =>
      !isRemoteWorkspace && canOpenFiles && flowCompletionService
        ? createInlineNextActionSource({
            workspaceKey: nextEditKey,
            workspacePath: workspaceRoot,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            path,
            service: flowCompletionService,
            onOpenFile: (target, line) => onOpenFileRef.current?.(target, line),
            onReviewEdit: (edit) => inlineEditRef.current?.review(edit),
          })
        : null,
    [
      isRemoteWorkspace,
      canOpenFiles,
      flowCompletionService,
      nextEditKey,
      workspaceRoot,
      workspaceIdentity,
      path,
    ],
  );
  // "Continue with agent" of the edit flow panel: one message to the side pane's task.
  const flowAgentService = servicesResolution.services.orvletAgentService ?? null;
  const sendEditFlowToTask = useMemo(
    () =>
      flowAgentService && taskId
        ? (text: string) =>
            sendSteerTextToTask({
              agentService: flowAgentService,
              scope: {
                workspacePath: workspaceRoot,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                ...(remoteSessionId ? { remoteSessionId } : {}),
              },
              taskId,
              text,
              label: "edit-flow",
            })
        : null,
    [flowAgentService, remoteSessionId, taskId, workspaceIdentity, workspaceRoot],
  );
  /** After a save: where else the change is probably needed, from the project's code map. */
  const findNextEdits = useCallback(
    async (previous: string, saved: string, cursorLine: number) => {
      if (!codeMapService) return;
      const hints = changedDefinitionHints(previous, saved);
      if (hints.changedLines.length === 0 && hints.removedNames.length === 0) return;
      const store = useNextEditStore.getState();
      const token = store.begin(nextEditKey);
      try {
        const result = await codeMapService.nextEditLocations({
          workspace: {
            workspacePath: workspaceRoot,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          },
          path,
          ...hints,
        });
        if (result.status !== "ok") return;
        const names = result.symbols.map((symbol) => symbol.name);
        if (
          !useNextEditStore
            .getState()
            .set(nextEditKey, token, names, result.locations, { path, line: cursorLine })
        )
          return;
        const files = new Set(result.locations.map((location) => location.path)).size;
        const places = result.locations.length;
        setStatus({
          tone: "info",
          text: `Saved. ${places} ${places === 1 ? "place" : "places"} in ${files} other ${files === 1 ? "file uses" : "files use"} ${describeNextEditSymbols(names)}${canOpenFiles ? ": Tab goes to the next one." : "."}`,
        });
      } catch (error) {
        logger.warn("[FileEditor] finding next-edit locations failed", {
          error: getErrorMessage(error),
        });
      }
    },
    [canOpenFiles, codeMapService, nextEditKey, path, workspaceIdentity, workspaceRoot],
  );

  const read = useCallback(
    async (replace: boolean): Promise<"loaded" | "unchanged" | "failed"> => {
      const generation = ++generationRef.current;
      try {
        const result = await fileService.readWorkspaceTextFile({ workspaceRoot, path });
        if (generation !== generationRef.current) return "unchanged";
        if (result.status !== "ok") {
          setLoadError(result.message);
          return "failed";
        }
        setLoadError(null);
        const store = useFileEditorDraftStore.getState();
        const existing = store.drafts[draftKey];
        if (existing && !replace && existing.version.sha256 === result.version.sha256)
          return "unchanged";
        if (existing && existing.version.sha256 !== result.version.sha256) {
          await recordExternalEditFlowText(result.content, { allowDirtyDraft: replace });
        }
        if (generation !== generationRef.current || store.drafts[draftKey] !== existing)
          return "unchanged";
        const restored = existing && !replace && isDraftDirty(existing);
        store.load(draftKey, result.content, result.version, replace);
        // A file loaded or reloaded from disk (the agent may have changed it) keeps next-edit locations current.
        useNextEditStore.getState().refresh(nextEditKey, path, result.content);
        // A new version while co-editing: the file is checked again (specs/collab-coediting.md, "Disk changes").
        void coeditRecheck();
        if (restored) setStatus({ tone: "info", text: "Restored your unsaved changes." });
        return "loaded";
      } catch (error) {
        if (generation !== generationRef.current) return "unchanged";
        logger.warn("[FileEditor] reading the file failed", { error: getErrorMessage(error) });
        setLoadError(getErrorMessage(error));
        return "failed";
      } finally {
        if (generation === generationRef.current) setLoading(false);
      }
    },
    [
      coeditRecheck,
      draftKey,
      fileService,
      nextEditKey,
      path,
      recordExternalEditFlowText,
      workspaceRoot,
    ],
  );

  // Per-change review of agent edits to this open file (specs/editor-agent-hunk-review.md).
  const agentHunkStatus = useCallback((text: string, tone: "info" | "error") => setStatus({ tone, text }), []);
  const reloadForAgentReview = useCallback(() => read(true), [read]);
  const agentReview = useAgentHunkReview({
    draftKey,
    draft,
    workspaceRoot,
    path,
    fileService,
    reload: reloadForAgentReview,
    onStatus: agentHunkStatus,
  });
  useAgentHunkDiskWatch({
    active: agentReview.active && !agentReview.external,
    draftKey,
    workspaceRoot,
    path,
    graceMs: AGENT_HUNK_EXTERNAL_GRACE_MS,
    fileService,
    fileWatcherService: isRemoteWorkspace ? null : (servicesResolution.services.fileWatcherService ?? null),
  });
  // A working-set Undo writes the file's earlier text: the hunk review of this open file is over.
  const reloadAfterWorkingSetUndo = useCallback(async () => {
    useAgentHunkReviewStore.getState().clear(draftKey);
    await read(true);
  }, [draftKey, read]);

  useEffect(() => {
    // Invalidate any previous file's in-flight read and reset view-local state cleanly.
    generationRef.current += 1;
    lastCheckRef.current = 0;
    setConflict(null);
    setComparing(false);
    setCompareDiffStyle("unified");
    setStatus(null);
    setLoadError(null);
    setViewMode("file");
    setDiffResult(null);
    setDiffError("");
    setDiffLoading(false);
    setSymbolOutlineOpen(false);
    setCursor(INITIAL_EDITOR_CURSOR);
    setDiagnostics(EMPTY_DIAGNOSTIC_SUMMARY);
    setSaving(inFlightSavesRef.current.has(draftKey));
    const existing = useFileEditorDraftStore.getState().drafts[draftKey];
    if (existing && isDraftDirty(existing)) {
      setLoading(false);
      setStatus({ tone: "info", text: "Restored your unsaved changes." });
      return () => {
        generationRef.current += 1;
      };
    }
    setLoading(true);
    void read(false);
    return () => {
      generationRef.current += 1;
    };
  }, [draftKey, read]);

  /** Saves the draft; resolves true when the file on disk now holds it (or nothing needed saving). */
  const save = useCallback(
    async (overwrite = false): Promise<boolean> => {
      const targetDraftKey = draftKey;
      const current = useFileEditorDraftStore.getState().drafts[targetDraftKey];
      if (!current || inFlightSavesRef.current.has(targetDraftKey)) return false;
      if (!overwrite && !isDraftDirty(current)) return true;
      inFlightSavesRef.current.add(targetDraftKey);
      if (activeDraftKeyRef.current === targetDraftKey) {
        setSaving(true);
        setStatus(null);
      }
      const savedText = current.text;
      const savedLineEnding = current.lineEnding;
      const previousText = current.baseText;
      const guestToken = useCollabCoeditStore.getState().guestTouched.get(guestTouchedFileKey(nextEditKey, path));
      try {
        const result = await fileService.writeWorkspaceTextFile({
          workspaceRoot,
          path,
          content: applyLineEnding(savedText, savedLineEnding),
          expectedSha256: current.version.sha256,
          ...(overwrite ? { overwrite: true } : {}),
        });
        if (result.status === "saved") {
          useFileEditorDraftStore.getState().markSaved(targetDraftKey, savedText, result.version, savedLineEnding);
          // Locations in this file the save already fixed are no longer next edits.
          useNextEditStore.getState().refresh(nextEditKey, path, savedText);
          // Cross-file edit tracking (specs/editor-edit-flow.md): local projects only.
          // The Host decides which files may be tracked (real path inside the project, no secrets).
          if (flowCompletionService) {
            void recordCheckedEdit({
              service: flowCompletionService,
              workspaceKey: nextEditKey,
              workspacePath: workspaceRoot,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              path,
              previous: previousText,
              saved: savedText,
              // Guest-typed text is never recorded as the host's own edit (specs/editor-edit-flow.md).
              guest: Boolean(guestToken),
            }).then((recorded) => useCollabCoeditStore.getState().savedRecorded(nextEditKey, path, guestToken, recorded));
          }
          if (activeDraftKeyRef.current === targetDraftKey) {
            setConflict(null);
            setComparing(false);
            setStatus({ tone: "info", text: "Saved." });
            onSaved?.(savedText);
            const cursorOffset = editorRef.current?.getSelection().start ?? 0;
            void findNextEdits(
              previousText,
              savedText,
              savedText.slice(0, cursorOffset).split("\n").length,
            );
          }
          return true;
        }
        if (activeDraftKeyRef.current === targetDraftKey) {
          if (result.status === "conflict") {
            setConflict({ current: result.current });
            setComparing(false);
          } else {
            setStatus({ tone: "error", text: result.message });
          }
        }
        return false;
      } catch (error) {
        logger.warn("[FileEditor] saving the file failed", { error: getErrorMessage(error) });
        if (activeDraftKeyRef.current === targetDraftKey) {
          setStatus({ tone: "error", text: `Could not save: ${getErrorMessage(error)}` });
        }
        return false;
      } finally {
        inFlightSavesRef.current.delete(targetDraftKey);
        setSaving(inFlightSavesRef.current.has(activeDraftKeyRef.current));
      }
    },
    [
      draftKey,
      fileService,
      findNextEdits,
      flowCompletionService,
      nextEditKey,
      onSaved,
      path,
      workspaceIdentity,
      workspaceRoot,
    ],
  );

  const reload = useCallback(async () => {
    if (isDraftDirty(useFileEditorDraftStore.getState().drafts[draftKey])) {
      const confirmed = await confirm({
        title: "Discard your changes and reload?",
        description: `The unsaved changes to ${fileName} are lost and the file is read again from disk.`,
        confirmLabel: "Reload",
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
    }
    const outcome = await read(true);
    if (outcome === "loaded" || outcome === "unchanged") {
      setConflict(null);
      setComparing(false);
      setStatus({ tone: "info", text: "Reloaded from disk." });
    }
  }, [confirm, draftKey, fileName, read]);

  const revert = useCallback(async () => {
    const current = useFileEditorDraftStore.getState().drafts[draftKey];
    if (!current || !isDraftDirty(current)) return;
    const confirmed = await confirm({
      title: "Revert your changes?",
      description: `The unsaved changes to ${fileName} are discarded.`,
      confirmLabel: "Revert",
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    useFileEditorDraftStore.getState().revert(draftKey);
    setStatus({ tone: "info", text: "Reverted to the version on disk." });
  }, [confirm, draftKey, fileName]);

  useEditorAutoSave({
    draftKey,
    autoSave: editorSettings.autoSave,
    loading,
    saving,
    conflict: conflict !== null,
    // Agent hunks under review and a co-edit session decide their own save moment.
    held: agentReview.active || coedit.active,
    save,
  });
  const saveMode = saveModeLabels(editorSettings.autoSave);

  const done = useCallback(() => {
    if (isDraftDirty(useFileEditorDraftStore.getState().drafts[draftKey])) {
      setStatus({ tone: "error", text: "Save or revert your changes first." });
      return;
    }
    onDone?.();
  }, [draftKey, onDone]);

  const recheckWhenClean = useCallback(() => {
    useFileEditorDraftStore.getState().viewed(draftKey);
    const current = useFileEditorDraftStore.getState().drafts[draftKey];
    if (!current || isDraftDirty(current) || loading || inFlightSavesRef.current.has(draftKey)) return;
    const now = Date.now();
    if (now - lastCheckRef.current < FOCUS_RECHECK_MS) return;
    lastCheckRef.current = now;
    void read(false).then((outcome) => {
      if (outcome === "loaded")
        setStatus({ tone: "info", text: "Reloaded: the file changed on disk." });
    });
  }, [draftKey, loading, read]);

  const openFind = useCallback(() => editorRef.current?.openFind(), []);
  const openFindReplace = useCallback(() => editorRef.current?.openFindAndReplace(), []);
  const openGoToLine = useCallback(() => editorRef.current?.openGoToLine(), []);
  const openSymbols = useCallback(() => {
    if (viewMode === "diff") setViewMode("file");
    setSymbolOutlineOpen((open) => !open);
  }, [viewMode]);
  const loadSymbols = useCallback(
    () => editorRef.current?.collectSymbols(fileName) ?? Promise.resolve({ source: "none" as const, symbols: [] }),
    [fileName],
  );
  const toggleLineEnding = useCallback(() => {
    const current = useFileEditorDraftStore.getState().drafts[draftKey];
    if (!current) return;
    const next = current.lineEnding === "lf" ? "crlf" : "lf";
    useFileEditorDraftStore.getState().setLineEnding(draftKey, next);
    setStatus({ tone: "info", text: `Line ending set to ${next.toUpperCase()} (save to write).` });
  }, [draftKey]);

  /**
   * Shortcuts that apply anywhere inside the editor. The window handles ⌘F at capture time before
   * the editor sees it, so the editor's own find is opened here (specs/file-editor.md).
   */
  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const key = event.key.toLowerCase();
      if (isMod(event) && !event.shiftKey && key === "s") {
        event.preventDefault();
        event.stopPropagation();
        void save();
        return;
      }
      if (isMod(event) && !event.shiftKey && key === "f") {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.altKey && !event.shiftKey && event.code === "KeyF") {
        event.preventDefault();
        event.stopPropagation();
        openFindReplace();
        return;
      }
      // ⇧⌥O: Go to symbol outline (no global shortcut conflict on macOS, Windows or Linux).
      if (!event.metaKey && !event.ctrlKey && event.altKey && event.shiftKey && event.code === "KeyO") {
        event.preventDefault();
        event.stopPropagation();
        openSymbols();
        return;
      }
      // ⌥⌘K / Ctrl+Alt+K: ⌘K is the app's Command Center (specs/inline-prompt-editing.md).
      if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        !event.shiftKey &&
        event.code === "KeyK"
      ) {
        event.preventDefault();
        event.stopPropagation();
        inlineEditRef.current?.open();
        return;
      }
      if (isMod(event) && key === "g" && editorRef.current?.isFindOpen()) {
        event.preventDefault();
        event.stopPropagation();
        editorRef.current.findNext(event.shiftKey);
      }
    },
    [openFind, openFindReplace, openSymbols, save],
  );

  const vimHandlers = useMemo(
    () => ({
      save: () => save(),
      isDirty: () => isDraftDirty(useFileEditorDraftStore.getState().drafts[draftKey]),
      close: () => (onClose ?? onDone)?.(),
      discard: () => useFileEditorDraftStore.getState().revert(draftKey),
    }),
    [draftKey, onClose, onDone, save],
  );

  const setEditorStatus = useCallback(
    (text: string, tone: "info" | "error") => setStatus({ tone, text }),
    [],
  );
  const handleViewportPromptSuggestionChange = useCallback(
    (text: string | null) => {
      const next = text ? { key: viewportSuggestionKey, text } : null;
      setViewportSuggestion((current) =>
        current?.key === next?.key && current?.text === next?.text ? current : next,
      );
      if (next) {
        const dismissalKey = `${next.key}\0${next.text}`;
        setDismissedViewportSuggestion((current) => (current === dismissalKey ? current : null));
      }
    },
    [viewportSuggestionKey],
  );
  const shownViewportSuggestion =
    viewportPromptSuggestionsEnabled &&
    viewportSuggestion?.key === viewportSuggestionKey &&
    dismissedViewportSuggestion !== `${viewportSuggestionKey}\0${viewportSuggestion.text}`
      ? viewportSuggestion.text
      : null;
  const dismissViewportPromptSuggestion = useCallback(() => {
    if (shownViewportSuggestion) {
      setDismissedViewportSuggestion(`${viewportSuggestionKey}\0${shownViewportSuggestion}`);
    }
  }, [shownViewportSuggestion, viewportSuggestionKey]);
  const useViewportPromptSuggestion = useCallback(() => {
    if (!shownViewportSuggestion) return;
    routeVisibleEditorPrompt(
      {
        text: shownViewportSuggestion,
        workspacePath: workspaceRoot,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      },
      {
        addToChat: requestTextAddToChat,
        addToDraft: (workspacePath, text, identity) => {
          useOrvletSessionStore.getState().requestComposerTextInsert(workspacePath, text, identity);
        },
      },
    );
    setViewportSuggestion(null);
    setDismissedViewportSuggestion(`${viewportSuggestionKey}\0${shownViewportSuggestion}`);
  }, [shownViewportSuggestion, workspaceIdentity, workspaceRoot]);
  useEffect(() => {
    if (viewportPromptSuggestionsEnabled) return;
    setViewportSuggestion(null);
    setDismissedViewportSuggestion(null);
  }, [viewportPromptSuggestionsEnabled]);

  if (loading && !draft) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-ui-base text-foreground-subtle">
        <LoaderIcon className="size-4 animate-spin" /> Loading {fileName}…
      </div>
    );
  }

  if (!draft) {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
        data-testid="file-editor-error"
      >
        <p className="text-ui-base text-foreground">{fileName} cannot be edited here.</p>
        <p className="text-ui-sm text-foreground-subtle">
          {loadError ?? "The file could not be read."}
        </p>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void read(true)}>
            <RotateCcwIcon />
            Try again
          </Button>
          {onDone ? (
            <Button type="button" size="sm" variant="ghost" onClick={onDone}>
              Back to viewer
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col"
      data-testid="file-editor"
      data-file-editor=""
      data-dirty={dirty ? "true" : "false"}
      onKeyDown={handleEditorKeyDown}
    >
      <div
        className="@container/editor-toolbar flex min-h-9 min-w-0 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border bg-background px-2.5 py-1"
        role="toolbar"
        aria-label="Editor"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {headerLeading ? (
            <>
              <div className="hidden min-w-0 shrink overflow-hidden @[420px]/editor-toolbar:block">{headerLeading}</div>
              <span aria-hidden="true" className="hidden h-3.5 w-px shrink-0 bg-border @[420px]/editor-toolbar:block" />
            </>
          ) : null}
          <span
            className={cn(
              "shrink-0 items-center gap-1 text-ui-sm",
              dirty
                ? "flex text-foreground"
                : "hidden text-foreground-subtlest @[360px]/editor-toolbar:flex",
            )}
            title={dirty ? "Edited" : "Saved"}
            data-testid="file-editor-state"
          >
            {dirty ? (
              <>
                <CircleIcon className="size-2 fill-current" aria-hidden />
                <span>Edited</span>
              </>
            ) : (
              <>
                <CheckIcon className="size-3" aria-hidden />
                <span>Saved</span>
              </>
            )}
          </span>
          {vimMode ? (
            <span
              className="shrink-0 rounded-sm bg-surface px-1.5 font-mono text-ui-sm capitalize text-foreground-subtle"
              data-testid="file-editor-vim-mode"
              title="Vim mode"
            >
              {vimMode}
            </span>
          ) : null}
          <LanguageServerStatusChip status={languageServerStatus} />
          <CompletionStatusChip status={completionStatus} onAllowRemote={allowInlineCompletions} />
          <AgentPresenceChip presences={agentPresences} />
        </div>
        <div className="ml-auto flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-1">
          {canShowDiff ? (
            <SegmentedControl
              value={viewMode}
              onValueChange={setViewMode}
              label="File or diff"
              className="shrink-0"
              options={[
                { value: "file", label: "File", testId: "file-editor-view-file" },
                { value: "diff", label: "Diff", testId: "file-editor-view-diff" },
              ]}
            />
          ) : null}
          {dirty || saving ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => void save()}
              title="Save (⌘S)"
              data-testid="file-editor-save"
            >
              {saving ? <LoaderIcon className="animate-spin" /> : <SaveIcon />}
              <span className="hidden @[360px]/editor-toolbar:inline">Save</span>
            </Button>
          ) : null}
          {saveMode.toolbar.includes("cancel") ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => void revert()}
              title="Cancel: discard your unsaved changes"
              data-testid="file-editor-cancel"
            >
              Cancel
            </Button>
          ) : null}
          <SelectionFilterAction
            ref={selectionFilterRef}
            fileService={fileService}
            editorRef={editorRef}
            hasSelection={hasSelection}
            draftKey={draftKey}
            workspaceRoot={workspaceRoot}
            workspaceIdentity={workspaceIdentity}
            path={path}
            composing={composing}
            onOpenOutput={onOpenFilterOutput}
            className={hasSelection ? "hidden @[640px]/editor-toolbar:inline-flex" : "hidden"}
          />
          <InlinePromptEditAction
            ref={inlineEditRef}
            editorRef={editorRef}
            draftKey={draftKey}
            path={path}
            composing={composing}
            generate={inlineEditGenerate}
            modelLabel={inlineEditSelection ? String(inlineEditSelection.modelId) : null}
            className="hidden @[680px]/editor-toolbar:inline-flex"
          />
          <EditorClipsAction
            ref={clipsRef}
            editorRef={editorRef}
            className="hidden @[1320px]/editor-toolbar:inline-flex"
          />
          {coedit.available ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={coedit.active}
              title={
                coedit.active
                  ? "Stop co-editing this file with the guest"
                  : "Co-edit this file with the guest of the shared task"
              }
              onClick={() => (coedit.active ? coedit.stop() : void coedit.start())}
              data-testid="file-editor-coedit"
            >
              <UsersIcon />
              {coedit.active ? "Stop co-editing" : "Co-edit"}
            </Button>
          ) : null}
          {isTex ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={texPreviewOpen}
              onClick={() => setTexPreviewOpen((value) => !value)}
              data-testid="file-editor-tex-preview-toggle"
            >
              PDF
            </Button>
          ) : null}
          {isMarkdown ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={markdownPreview}
              onClick={() => setMarkdownPreview((value) => !value)}
              data-testid="file-editor-markdown-preview-toggle"
            >
              Preview
            </Button>
          ) : null}
          {isSvg ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={svgPreview}
              onClick={() => setSvgPreview((value) => !value)}
              data-testid="file-editor-svg-preview-toggle"
            >
              Preview
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            className="hidden @[1180px]/editor-toolbar:inline-flex"
            aria-label="Reload file"
            title="Reload file"
            onClick={() => void reload()}
            data-testid="file-editor-reload"
          >
            <RotateCcwIcon aria-hidden="true" />
            <span>Reload</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            className="hidden @[1180px]/editor-toolbar:inline-flex"
            aria-label={intl.formatMessage({ id: "fileEditor.pinSymbol" })}
            title={intl.formatMessage({ id: "fileEditor.pinSymbolTitle" })}
            onClick={() => void pinSymbolToPromptContext()}
            data-testid="file-editor-pin-symbol"
          >
            <PinIcon aria-hidden="true" />
            <span>Pin</span>
          </Button>
          {onDone ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="hidden @[480px]/editor-toolbar:inline-flex"
              onClick={done}
              title="Switch back to read-only viewer"
            >
              Read-only
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="ghost-muted"
                className="w-6 px-0 @[360px]/editor-toolbar:w-auto @[360px]/editor-toolbar:px-2"
                aria-label="More editor actions"
                title="More editor actions"
                data-testid="file-editor-more-actions"
              >
                <EllipsisIcon className="size-3.5 shrink-0 @[360px]/editor-toolbar:hidden" aria-hidden="true" />
                <span className="hidden @[360px]/editor-toolbar:inline">Actions</span>
                <ChevronDownIcon className="hidden size-3 shrink-0 text-foreground-subtle @[360px]/editor-toolbar:inline" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {onDone ? (
                <>
                  <DropdownMenuItem onSelect={done}>
                    Switch to read-only viewer
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuItem
                disabled={composing || !hasSelection}
                onSelect={() => selectionFilterRef.current?.open()}
              >
                Filter selection…
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={composing}
                onSelect={() => inlineEditRef.current?.open()}
              >
                Edit with model…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => clipsRef.current?.open()}>
                Insert clip…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={openFind}>
                Find
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={openFindReplace}>
                Find and replace…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={openGoToLine}>
                Go to line…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={openSymbols}>
                Go to symbol…
              </DropdownMenuItem>
              {languageServerStatus?.kind === "connected" || diagnostics.total > 0 ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => editorRef.current?.openProblemsPanel()}>
                    Problems panel
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={diagnostics.total === 0} onSelect={() => editorRef.current?.nextProblem()}>
                    Next problem
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={diagnostics.total === 0} onSelect={() => editorRef.current?.previousProblem()}>
                    Previous problem
                  </DropdownMenuItem>
                </>
              ) : null}
              {editorSettings.showGitChanges && gitService ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => editorRef.current?.jumpToNextChange()}>
                    Next uncommitted change
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => editorRef.current?.jumpToPreviousChange()}>
                    Previous uncommitted change
                  </DropdownMenuItem>
                </>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                checked={editorSettings.softWrap}
                onCheckedChange={(checked) => updateEditorSettings({ softWrap: Boolean(checked) })}
              >
                Wrap long lines
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={editorSettings.showWhitespace}
                onCheckedChange={(checked) => updateEditorSettings({ showWhitespace: Boolean(checked) })}
              >
                Show whitespace
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!dirty} onSelect={() => void revert()}>
                Revert changes
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void reload()}>
                Reload file
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void pinSymbolToPromptContext()}>
                {intl.formatMessage({ id: "fileEditor.pinSymbol" })}
              </DropdownMenuItem>
              {extraMenuItems ? (
                <>
                  <DropdownMenuSeparator />
                  {extraMenuItems}
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {!trustBannerDismissed ? (
        <LanguageServerTrustBanner
          status={languageServerStatus}
          subtle={viewMode === "diff"}
          {...(folderTrust.unavailable ? {} : { onTrustFolder: trustFolder })}
          onDismiss={dismissTrustBanner}
        />
      ) : null}

      <SymbolOutlineBar
        open={symbolOutlineOpen && viewMode === "file"}
        fileName={fileName}
        loadSymbols={loadSymbols}
        onSelect={(symbol) => editorRef.current?.jumpTo(symbol.line, symbol.column)}
        onClose={() => {
          setSymbolOutlineOpen(false);
          editorRef.current?.focus();
        }}
      />

      {shownViewportSuggestion ? (
        <ViewportPromptSuggestion
          text={shownViewportSuggestion}
          onUse={useViewportPromptSuggestion}
          onDismiss={dismissViewportPromptSuggestion}
        />
      ) : null}

      <AgentHunkReviewBar review={agentReview} />

      {conflict ? (
        <div
          className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface px-3 py-2"
          role="alert"
          data-testid="file-editor-conflict"
        >
          <p className="text-ui-base text-foreground">
            {conflict.current
              ? "This file changed on disk after you opened it."
              : "This file was deleted on disk."}
          </p>
          <p className="text-ui-sm text-foreground-subtle">
            {conflict.current
              ? "Reload to see the new version (your changes are discarded), compare the two, or overwrite the file with your version."
              : "Your changes are kept here. The editor does not create files."}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {conflict.current ? (
              <>
                {saveMode.conflict.includes("reload") ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void reload()}
                    data-testid="file-editor-conflict-reload"
                  >
                    <RotateCcwIcon />
                    Reload
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-pressed={comparing}
                  disabled={conflict.current.content === undefined}
                  title={
                    conflict.current.content === undefined
                      ? "The version on disk is not text that can be compared."
                      : undefined
                  }
                  onClick={() => setComparing((value) => !value)}
                  data-testid="file-editor-conflict-compare"
                >
                  <FileDiffIcon />
                  {comparing ? "Hide comparison" : "Compare"}
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={!conflict.current || saving}
              onClick={() => void save(true)}
              data-testid="file-editor-conflict-overwrite"
            >
              {saveMode.conflict.includes("discard") ? "Override" : "Overwrite"}
            </Button>
            {saveMode.conflict.includes("discard") ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!conflict.current}
                onClick={() => void reload()}
                data-testid="file-editor-conflict-discard"
              >
                Discard
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setConflict(null);
                  setComparing(false);
                }}
              >
                Cancel
              </Button>
            )}
          </div>
          {comparing && conflict.current?.content !== undefined ? (
            <div
              className="max-h-[40vh] overflow-auto rounded-md border border-border"
              data-testid="file-editor-compare"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1">
                <p className="text-ui-sm text-foreground-subtle">
                  {compareDiffStyle === "split"
                    ? "Left: on disk · Right: your version"
                    : "On disk → Your version"}
                </p>
                <SegmentedControl
                  value={compareDiffStyle}
                  onValueChange={setCompareDiffStyle}
                  label="Comparison layout"
                  className="shrink-0"
                  options={[
                    { value: "unified", label: "Unified" },
                    { value: "split", label: "Split" },
                  ]}
                />
              </div>
              <DiffViewer
                oldFile={{
                  name: fileName,
                  contents: conflict.current.content.replace(/\r\n?/gu, "\n"),
                }}
                newFile={{ name: fileName, contents: draft.text }}
                diffStyle={compareDiffStyle}
                diffClassName="block"
                fontSizePx={fontSizePx}
                lightTheme={codePreviewSettings.lightTheme}
                darkTheme={codePreviewSettings.darkTheme}
                themeType={resolvedTheme}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {lfsPointer && draft.text === draft.baseText ? (
        <div className="p-3" aria-label={`Contents of ${fileName}`}>
          <LfsPointerCard pointer={lfsPointer} fileName={fileName} />
        </div>
      ) : null}
      <div
        className={lfsPointer && draft.text === draft.baseText ? "hidden" : "relative flex min-h-0 flex-1 bg-background"}
        aria-label={lfsPointer && draft.text === draft.baseText ? undefined : `Contents of ${fileName}`}
      >
        {viewMode === "diff" ? (
          <EditorDiffPanel
            fileName={fileName}
            dirty={dirty}
            baseText={draft.baseText}
            draftText={draft.text}
            diffLoading={diffLoading}
            diffError={diffError}
            diffResult={diffResult}
            fontSizePx={fontSizePx}
            lightTheme={codePreviewSettings.lightTheme}
            darkTheme={codePreviewSettings.darkTheme}
            themeType={resolvedTheme}
            onRefresh={() => setDiffRefreshKey((value) => value + 1)}
          />
        ) : (
        <CodeEditorView
          key={draftKey}
          handleRef={editorRef}
          fileName={fileName}
          path={path}
          workspacePath={workspaceRoot}
          workspaceIdentity={workspaceIdentity}
          text={draft.text}
          baseText={draft.baseText}
          baseVersion={draft.version.sha256}
          agentHunks={agentReview.display}
          indentUnit={indentUnit}
          fontSizePx={fontSizePx}
          dark={resolvedTheme === "dark"}
          settings={editorSettings}
          gitService={gitService ?? null}
          blameLabels={blameLabels}
          vim={vimHandlers}
          onChange={(text) => useFileEditorDraftStore.getState().setText(draftKey, text)}
          onViewportPromptSuggestionChange={
            viewportPromptSuggestionsEnabled ? handleViewportPromptSuggestionChange : undefined
          }
          onFocus={recheckWhenClean}
          onSelectionChange={setHasSelection}
          onCursorChange={setCursor}
          onDiagnosticsChange={setDiagnostics}
          onComposingChange={setComposing}
          onStatus={setEditorStatus}
          onVimModeChange={setVimMode}
          languageServer={languageServer}
          onLanguageServerStatus={setLanguageServerStatus}
          languageServerRetryKey={languageServerRetryKey}
          completionService={
            servicesResolution.isRemoteTarget
              ? null
              : (servicesResolution.services.editorCompletionService ?? null)
          }
          onCompletionStatus={setCompletionStatus}
          debug={debugMarks}
          revealLine={revealLine ?? null}
          nextEdit={nextEditSource}
          nextAction={nextActionSource}
          // Ready remote workspaces show carets too (specs/ghost-caret-indicators.md): the hook
          // already returns none until the owning remote session and service are ready.
          agentPresences={agentPresences}
          coedit={coeditBinding}
        />
        )}
        {isTex && texPreviewOpen ? <TexPdfPane state={texPreview.state} onRecompile={texPreview.recompile} fileName={fileName} /> : null}
      </div>

      {fileName.endsWith(".scene.svg") || fileName.endsWith(".excalidraw") ? <EditableScenePanel text={draft.text} fileName={fileName} onChange={(text) => useFileEditorDraftStore.getState().setText(draftKey, text)} /> : null}
      {isJsonlFileName(fileName) ? <JsonlDraftPreview key={draftKey} text={draft.text} fileName={fileName} /> : null}
      {isSoundProjectPath(fileName) ? <SoundProjectDraftPreview key={draftKey} text={draft.text} path={path} fileService={fileService} /> : null}
      {isMarkdown && markdownPreview ? <MarkdownDraftPreview text={draft.text} fileName={fileName} {...(workspaceRoot ? { workspacePath: workspaceRoot } : {})} /> : null}
      {isSvg && svgPreview ? <SvgDraftPreview text={draft.text} fileName={fileName} /> : null}

      {isRemoteWorkspace ? null : (
        <AgentWorkingSetPanel
          workspaceKey={nextEditKey}
          workspaceRoot={workspaceRoot}
          fileService={fileService}
          openPath={path}
          reloadOpenFile={reloadAfterWorkingSetUndo}
        />
      )}

      {isRemoteWorkspace ? null : (
        <EditFlowPanel
          workspaceKey={nextEditKey}
          workspaceRoot={workspaceRoot}
          {...(workspaceIdentity ? { workspaceIdentity } : {})}
          service={servicesResolution.services.editorCompletionService ?? null}
          sendToTask={sendEditFlowToTask}
          {...(onOpenFile ? { onOpenFile } : {})}
        />
      )}

      {coedit.active || coedit.message ? (
        <div
          className="shrink-0 border-t border-border px-3 py-1 text-ui-sm text-foreground-subtle"
          role="status"
          data-testid="file-editor-coedit-status"
        >
          {coedit.active
            ? `Co-editing with ${coedit.guestName ?? "guests (none joined yet)"}. Their edits appear here as they type; only you save the file.${coedit.message ? ` ${coedit.message}` : ""}`
            : coedit.message}
        </div>
      ) : null}

      {status || loadError ? (
        <div
          className={cn(
            "shrink-0 border-t border-border px-3 py-1 text-ui-sm",
            status?.tone === "error" || (!status && loadError)
              ? "text-destructive"
              : "text-foreground-subtle",
          )}
          role={status?.tone === "error" ? "alert" : "status"}
          data-testid="file-editor-status"
        >
          {status?.text ?? loadError}
        </div>
      ) : null}

      <EditorStatusBar
        {...(!servicesResolution.isRemoteTarget && servicesResolution.services.editorCompletionService
          ? { completionStatus } : {})}
        cursor={cursor}
        diagnostics={diagnostics}
        lspConnected={languageServerStatus?.kind === "connected"}
        untrustedDismissed={languageServerStatus?.kind === "untrusted" && trustBannerDismissed}
        {...(folderTrust.unavailable ? {} : { onTrustFolder: trustFolder })}
        lineEnding={draft.lineEnding}
        indentStyle={editorSettings.indentStyle}
        indentUnit={indentUnit}
        softWrap={editorSettings.softWrap}
        showWhitespace={editorSettings.showWhitespace}
        languageLabel={languageLabel}
        onOpenGoToLine={openGoToLine}
        onOpenSymbols={openSymbols}
        onOpenProblems={() => editorRef.current?.openProblemsPanel()}
        onNextProblem={() => editorRef.current?.nextProblem()}
        onPreviousProblem={() => editorRef.current?.previousProblem()}
        onToggleLineEnding={toggleLineEnding}
        onChangeIndentStyle={(indentStyle) => updateEditorSettings({ indentStyle })}
        onToggleSoftWrap={() => updateEditorSettings({ softWrap: !editorSettings.softWrap })}
        onToggleShowWhitespace={() => updateEditorSettings({ showWhitespace: !editorSettings.showWhitespace })}
      />
    </div>
  );
}

export default FileEditor;
