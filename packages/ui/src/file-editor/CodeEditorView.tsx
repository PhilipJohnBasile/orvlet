// The file editor's CodeMirror view (specs/file-editor.md, "Code editor"). A view of the draft, not a
// second owner: document changes are reported with `onChange`, and a `text` that did not come from
// the view (load, reload, revert) is written into it. Loading a new version clears undo history.
import { useEffect, useRef, useState, type Ref } from "react";
import { EditorSelection, EditorState, Text, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { IEditorCompletionService, IGitService } from "@orvlet/services";
import type { BlameLabels } from "@/lib/codeViewerBlame.js";
import type { FileEditorSettings } from "@/lib/fileEditorSettings.js";
import { logger } from "@/logger.js";
import { setBaseDocument } from "./codemirror/baseDocument.js";
import { colorSwatches, fileHasColorPreviews } from "./codemirror/colorSwatches.js";
import {
  coreEditorExtensions,
  createEditorCompartments,
  indentExtension,
  whitespaceExtension,
  type EditorCompartments,
} from "./codemirror/editorExtensions.js";
import { jumpToLineColumn } from "./codemirror/gotoLinePanel.js";
import type { DiagnosticSummary } from "./codemirror/lsp/diagnostics.js";
import type { OutlineCollectionResult } from "./codemirror/symbolOutline.js";
import type { EditorCursorInfo } from "./EditorStatusBar.js";
import { computeCursorInfo, createEditorTelemetryEmitter } from "./editorTelemetry.js";
import { useEditorGutters, type EditorDebugMarks } from "./useEditorGutters.js";
import { agentHunks, useAgentHunkDisplay, type AgentHunkDisplay } from "./codemirror/agentHunks.js";
import { softWrap } from "./codemirror/softWrap.js";
import { minimap } from "./codemirror/minimap.js";
import { orvletEditorTheme } from "./codemirror/theme.js";
import { clearVimEditorHandlers, loadVimExtension, setVimEditorHandlers, type VimEditorHandlers } from "./codemirror/vimMode.js";
import { minimalChange } from "./codemirror/editorSetup.js";
import { useEditorLanguage } from "./useEditorLanguage.js";
import { useLanguageServerAttachment, type CodeEditorLanguageServer, type LanguageServerStatus } from "./useLanguageServerAttachment.js";

export type { CodeEditorLanguageServer, LanguageServerStatus } from "./useLanguageServerAttachment.js";
import { useGhostTextAttachment, type CompletionStatus } from "./useGhostTextAttachment.js";
import type { InlineNextActionSource } from "./inlineNextActionSource.js";
import type { NextEditHintSource } from "./codemirror/nextEditHint.js";
import type { AgentPresence } from "./agentPresence.js";
import { useWorkbenchOverlays, type CoeditBinding } from "./useWorkbenchOverlays.js";
import { useCodeEditorHandle } from "./useCodeEditorHandle.js";
import { visibleEditorPromptSuggestion } from "@/v4/composer/promptSuggestions.js";
export type { CompletionStatus } from "./useGhostTextAttachment.js";
export { minimalChange } from "./codemirror/editorSetup.js";

export interface CodeEditorHandle {
  getText(): string;
  /** The main selection as offsets into the editor text. */
  getSelection(): { start: number; end: number };
  /** Replaces [start, end) with `text` as one undoable change; false when the range is out of date. */
  replaceRange(start: number, end: number, text: string): boolean;
  focus(): void;
  openFind(): void;
  openFindAndReplace(): void;
  openGoToLine(): void;
  jumpTo(line: number, column?: number): void;
  findNext(backwards: boolean): void;
  isFindOpen(): boolean;
  openProblemsPanel(): void;
  nextProblem(): void;
  previousProblem(): void;
  jumpToNextChange(): void;
  jumpToPreviousChange(): void;
  collectSymbols(fileName: string): Promise<OutlineCollectionResult>;
}

export { computeCursorInfo };

type GitSource = Pick<IGitService, "getDiffHunks" | "getBlame">;

export interface CodeEditorViewProps {
  handleRef: Ref<CodeEditorHandle>;
  fileName: string;
  path: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Draft text (editor form) and the version on disk it is based on. */
  text: string;
  baseText: string;
  baseVersion: string;
  indentUnit: string;
  fontSizePx: number;
  dark: boolean;
  settings: FileEditorSettings;
  gitService: GitSource | null;
  blameLabels: BlameLabels;
  vim: Omit<VimEditorHandlers, "notify">;
  onChange(text: string): void;
  onFocus(): void;
  onSelectionChange(hasSelection: boolean): void;
  onComposingChange(composing: boolean): void;
  onStatus(message: string, tone: "info" | "error"): void;
  /** The Vim mode while Vim mode is on, else null. */
  onVimModeChange(mode: string | null): void;
  languageServer?: CodeEditorLanguageServer | null;
  onLanguageServerStatus?(status: LanguageServerStatus): void;
  /** Bumped after the folder was trusted, to try the language server again. */
  languageServerRetryKey?: number;
  /** AI completions (Local Host); null for a remote workspace. */
  completionService?: IEditorCompletionService | null;
  onCompletionStatus?(status: CompletionStatus): void;
  /** Breakpoints and the paused line of the Run and Debug workbench (local workspaces). */
  debug?: EditorDebugMarks | null;
  /** Scrolls to a line (and optional column) once per request id (a stack frame, a test failure, go to definition). */
  revealLine?: { line: number; column?: number; requestId: string } | null;
  /** Live cursor and selection telemetry for the editor status bar. */
  onCursorChange?(cursor: EditorCursorInfo): void;
  /** Live LSP diagnostic counts for the editor status bar. */
  onDiagnosticsChange?(summary: DiagnosticSummary): void;
  /** Next-edit locations of this workspace (specs/next-edit-suggestions.md); null without a way to open files. */
  nextEdit?: NextEditHintSource | null;
  nextAction?: InlineNextActionSource | null;
  /** Where agents and subagents are working in this file (specs/ghost-caret-indicators.md); null for none. */
  agentPresences?: readonly AgentPresence[] | null;
  /** The co-edited file's shared text while this editor is co-edited (specs/collab-coediting.md). */
  coedit?: CoeditBinding | null;
  /** Pending agent changes with Accept and Reject (specs/editor-agent-hunk-review.md); null for none. */
  agentHunks?: AgentHunkDisplay | null;
  /** A local suggestion classified from the current viewport; raw source text never leaves the view. */
  onViewportPromptSuggestionChange?(suggestion: string | null): void;
}

export type { EditorDebugMarks };

export function CodeEditorView(props: CodeEditorViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<EditorCompartments | null>(null);
  const lastEmittedRef = useRef<string>(props.text);
  const baseVersionRef = useRef(props.baseVersion);
  const latest = useRef(props);
  latest.current = props;
  const telemetryRef = useRef(createEditorTelemetryEmitter());
  /** Extensions currently in each compartment, so a fresh state (reload) keeps them. */
  const currentRef = useRef<Record<keyof EditorCompartments, Extension>>({
    theme: [],
    language: [],
    wrap: [],
    whitespace: [],
    vim: [],
    gitChanges: [],
    blame: [],
    colors: [],
    indent: [],
    lsp: [],
    minimap: [],
    ghost: [],
    nextEdit: [],
    agentCarets: [],
    coedit: [],
    debug: [],
    agentHunks: agentHunks(),
  });

  const emitCursorIfChanged = (state: EditorState) =>
    telemetryRef.current.emitCursor(state, latest.current.onCursorChange);
  const emitDiagnosticsIfChanged = (state: EditorState) =>
    telemetryRef.current.emitDiagnostics(state, latest.current.onDiagnosticsChange);

  const extensions = (): Extension[] => {
    const compartments = compartmentsRef.current!;
    const current = currentRef.current;
    return [
      coreEditorExtensions(),
      compartments.vim.of(current.vim),
      compartments.theme.of(current.theme),
      compartments.language.of(current.language),
      compartments.wrap.of(current.wrap),
      compartments.whitespace.of(current.whitespace),
      compartments.gitChanges.of(current.gitChanges),
      compartments.blame.of(current.blame),
      compartments.colors.of(current.colors),
      compartments.indent.of(current.indent),
      compartments.lsp.of(current.lsp),
      compartments.minimap.of(current.minimap),
      // Before ghost text: its Tab runs only when no completion, edit suggestion or Tab hint shows.
      compartments.nextEdit.of(current.nextEdit),
      compartments.ghost.of(current.ghost),
      compartments.agentCarets.of(current.agentCarets),
      compartments.coedit.of(current.coedit),
      compartments.debug.of(current.debug),
      compartments.agentHunks.of(current.agentHunks),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const text = update.state.doc.toString();
          lastEmittedRef.current = text;
          latest.current.onChange(text);
        }
        if ((update.docChanged || update.viewportChanged) && latest.current.onViewportPromptSuggestionChange) {
          latest.current.onViewportPromptSuggestionChange(
            visibleEditorPromptSuggestion(update.state.doc, update.view.visibleRanges),
          );
        }
        if (update.selectionSet || update.docChanged) {
          latest.current.onSelectionChange(update.state.selection.ranges.some((range) => !range.empty));
          emitCursorIfChanged(update.state);
        }
        if (
          update.docChanged ||
          update.transactions.some((transaction) => transaction.effects.length > 0)
        ) {
          emitDiagnosticsIfChanged(update.state);
        }
        if (update.focusChanged && update.view.hasFocus) latest.current.onFocus();
      }),
      EditorView.domEventHandlers({
        compositionstart: () => latest.current.onComposingChange(true),
        compositionend: () => latest.current.onComposingChange(false),
      }),
    ];
  };

  const reconfigure = (key: keyof EditorCompartments, extension: Extension) => {
    currentRef.current[key] = extension;
    const view = viewRef.current;
    const compartment = compartmentsRef.current?.[key];
    if (view && compartment) view.dispatch({ effects: compartment.reconfigure(extension) });
  };

  // Create the view once per mounted editor (the parent keys this component by file).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    compartmentsRef.current = createEditorCompartments();
    currentRef.current.theme = orvletEditorTheme({ dark: props.dark, fontSizePx: props.fontSizePx });
    currentRef.current.indent = indentExtension(props.indentUnit);
    // The state starts at the version on disk; a restored dirty draft is applied as one change, so
    // the base document and the changes since are both known.
    const view = new EditorView({
      parent: host,
      state: EditorState.create({ doc: props.baseText, extensions: extensions() }),
    });
    viewRef.current = view;
    lastEmittedRef.current = props.baseText;
    const restored = minimalChange(props.baseText, props.text);
    if (restored) view.dispatch({ changes: restored });
    emitCursorIfChanged(view.state);
    emitDiagnosticsIfChanged(view.state);
    setVimEditorHandlers(view, {
      ...latest.current.vim,
      save: () => latest.current.vim.save(),
      isDirty: () => latest.current.vim.isDirty(),
      close: () => latest.current.vim.close(),
      discard: () => latest.current.vim.discard(),
      notify: (message) => latest.current.onStatus(message, "error"),
    });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (host.clientWidth > 0 && host.clientHeight > 0) {
          view.requestMeasure();
        }
      });
      resizeObserver.observe(host);
    }
    return () => {
      resizeObserver?.disconnect();
      clearVimEditorHandlers(view);
      view.destroy();
      viewRef.current = null;
    };
    // The view is created once; later prop changes are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Wait for CodeMirror's first layout so its visible ranges represent the displayed viewport.
  // Re-run when the local suggestion preference changes without recreating the editor view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !props.onViewportPromptSuggestionChange) return;
    const frame = requestAnimationFrame(() => {
      if (viewRef.current === view) {
        latest.current.onViewportPromptSuggestionChange?.(
          visibleEditorPromptSuggestion(view.state.doc, view.visibleRanges),
        );
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [props.onViewportPromptSuggestionChange]);

  // Draft text that did not come from the view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const versionChanged = baseVersionRef.current !== props.baseVersion;
    baseVersionRef.current = props.baseVersion;
    if (props.text === lastEmittedRef.current) {
      // A save (or nothing): update the base to the saved text (preserving any edits typed while
      // the save was in flight) and keep undo history intact.
      if (versionChanged) {
        const baseEffect =
          props.baseText === props.text
            ? setBaseDocument.of(view.state.doc)
            : setBaseDocument.of({
                base: Text.of(props.baseText.split("\n")),
                current: view.state.doc,
              });
        view.dispatch({ effects: baseEffect });
      }
      return;
    }
    lastEmittedRef.current = props.text;
    if (versionChanged && coeditRef.current) {
      // Co-editing: the new version is one change, so it flows into the shared text (and to the guest).
      const change = minimalChange(view.state.doc.toString(), props.text);
      if (change) view.dispatch({ changes: change, userEvent: "input.reload" });
      return;
    }
    if (versionChanged) {
      // Loaded or reloaded from disk: a fresh state without undo history.
      const head = Math.min(view.state.selection.main.head, props.text.length);
      view.setState(EditorState.create({ doc: props.text, selection: EditorSelection.cursor(head), extensions: extensions() }));
      return;
    }
    // Revert (or another in-place replacement): one undoable change.
    const change = minimalChange(view.state.doc.toString(), props.text);
    if (change) view.dispatch({ changes: change, userEvent: "input.revert" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.text, props.baseVersion]);

  useEffect(() => {
    reconfigure("theme", orvletEditorTheme({ dark: props.dark, fontSizePx: props.fontSizePx }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.dark, props.fontSizePx]);

  useEffect(() => {
    reconfigure("indent", indentExtension(props.indentUnit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.indentUnit]);

  const [narrowWrap, setNarrowWrap] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const width = host.clientWidth;
      setNarrowWrap(width > 0 && width < 420);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const { softWrap: wrap, wrapToIndent, hangingIndent } = props.settings;
    reconfigure("wrap", wrap || narrowWrap ? softWrap({ wrapToIndent, hangingIndent }) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.settings.softWrap, props.settings.wrapToIndent, props.settings.hangingIndent, narrowWrap]);

  useEffect(() => {
    reconfigure("whitespace", whitespaceExtension(props.settings.showWhitespace));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.settings.showWhitespace]);

  useEffect(() => {
    reconfigure("minimap", props.settings.showMinimap ? minimap() : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.settings.showMinimap]);

  useEffect(() => {
    reconfigure("colors", fileHasColorPreviews(props.fileName) ? colorSwatches() : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.fileName]);

  // Language: Tree-sitter, else an installed TextMate grammar, else a Lezer mode, else plain text.
  useEditorLanguage(props.fileName, (extension) => reconfigure("language", extension));

  // Vim mode is loaded only when it is on.
  useEffect(() => {
    let cancelled = false;
    if (!props.settings.vimMode) {
      reconfigure("vim", []);
      latest.current.onVimModeChange(null);
      return;
    }
    void loadVimExtension()
      .then((loaded) => {
        if (cancelled) return;
        reconfigure("vim", loaded.extension);
        const view = viewRef.current;
        if (view) loaded.watchMode(view, (mode) => latest.current.onVimModeChange(mode));
      })
      .catch((error: unknown) => {
        logger.warn("[FileEditor] loading Vim mode failed", { error: String(error) });
        latest.current.onStatus("Vim mode could not be loaded.", "error");
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.settings.vimMode]);

  // Git changes, blame, and debug breakpoint gutters.
  const { gitService, workspacePath, workspaceIdentity, path } = props;
  useEditorGutters({
    viewRef,
    baseVersionRef,
    latest,
    reconfigure,
    gitService,
    workspacePath,
    workspaceIdentity,
    path,
    baseVersion: props.baseVersion,
    showGitChangesSetting: props.settings.showGitChanges,
    showBlameSetting: props.settings.showBlame,
    debug: props.debug ?? null,
  });

  // Agent change review: the hunks belong to the text on disk, so they are re-sent after every load.
  useAgentHunkDisplay(viewRef, props.agentHunks ?? null, props.baseVersion);

  // Reveal a line (and optional column) once per request (after the file loaded).
  const revealRequest = props.revealLine?.requestId;
  const revealTarget = props.revealLine?.line;
  const revealColumn = props.revealLine?.column ?? 1;
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !revealRequest || !revealTarget) return;
    jumpToLineColumn(view, revealTarget, revealColumn);
    // A jump (next-edit Tab, go to definition) lands with keyboard focus, so the next Tab works here.
    view.focus();
  }, [revealRequest, revealTarget, revealColumn]);

  // Language intelligence: attach to the file's server through the Local Host.
  useLanguageServerAttachment({
    enabled: props.settings.languageServers && Boolean(props.languageServer),
    port: props.languageServer?.port ?? null,
    workspacePath,
    workspaceIdentity,
    path,
    reconfigure: (extension) => reconfigure("lsp", extension),
    latest,
    retryKey: props.languageServerRetryKey ?? 0,
  });

  // AI completions as ghost text.
  useGhostTextAttachment({
    enabled: props.settings.aiCompletions,
    service: props.completionService ?? null,
    workspacePath,
    workspaceIdentity,
    fileName: props.fileName,
    path,
    baseVersion: props.baseVersion,
    settings: props.settings,
    reconfigure: (extension) => reconfigure("ghost", extension),
    latest,
  });

  // Next-edit locations across dependent files, and where agents are working in the file.
  const coeditRef = useRef<CoeditBinding | null>(null);
  coeditRef.current = props.coedit ?? null;
  useWorkbenchOverlays({
    coedit: props.coedit ?? null,
    nextEdit: props.nextEdit ?? null,
    nextAction: props.nextAction ?? null,
    presences: props.agentPresences ?? null,
    baseVersion: props.baseVersion,
    viewRef,
    reconfigure,
  });

  useCodeEditorHandle(props.handleRef, viewRef);

  return <div ref={hostRef} className="h-full min-h-0 min-w-0 flex-1 overflow-hidden" data-testid="file-editor-code" />;
}
