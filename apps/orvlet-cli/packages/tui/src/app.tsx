import { useTuiComposerBindings } from "./app-composer-bindings.js";
import type { ModelUsageSummary, TodoItem, TurnId } from "@orvlet/contracts";
import { getOrvletCopy } from "@orvlet/i18n";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useClipboardImagePaste } from "./app-clipboard-image.js";
import { useClipboardTextPaste } from "./app-clipboard-text.js";
import { useTranscriptSearch } from "./app-transcript-search.js";
import { useSelectionCopy, type SelectionCopyResult } from "./app-copy.js";
import { useDraftAttachments } from "./app-draft-attachments.js";
import { useEffortCommandController } from "./app-effort-command.js";
import { useFileMentionController } from "./app-file-mentions.js";
import { useInputHistory } from "./app-input-history.js";
import type { PromptInputEditor } from "./app-input-pane.js";
import { useTuiKeyboardControls } from "./app-keyboard.js";
import { useModeCommandController } from "./app-mode-command.js";
import { useTuiModeSwitcher } from "./app-mode.js";
import { useModelCommandController } from "./app-model-command.js";
import type {
  ApprovalPrompt,
  CacheStats,
  ContextUsage,
  DraftAttachment,
  Message,
  ModifiedFileStat,
  NetworkRequest,
  QueuedInput,
  SelectionState,
  SlashSelectionState,
} from "./app-model.js";
import { createTuiPermissionRequester } from "./app-permission.js";
import { useTuiApplyResult } from "./app-result.js";
import { createSelectionState } from "./app-selection-state.js";
import { useSessionEventApplier } from "./app-session-event-handler.js";
import { useSidebarController } from "./app-sidebar-layout.js";
import { useSubagents } from "./app-subagents.js";
import { useSubmitValue } from "./app-submit-controller.js";
import { appendAgentResult } from "./app-submit.js";
import { useTuiThemeSync } from "./app-theme-sync.js";
import { AppView } from "./app-view.js";
import { useTuiWorkflowRuns } from "./app-workflow-controller.js";
import { useTuiPreferenceBindings, useTuiPreferencesController } from "./app-preferences-controller.js";
import type { TuiOptions } from "./types.js";
import { useClearedDraftSlot, useSessionSwitchClearsSlot, useWarnings } from "./app-v508-controls.js";
import { useTuiV508Wiring } from "./app-v508-wiring.js";
import { useLastAgentResponse, useReasoningHeading } from "./app-v537-hooks.js";

type TuiAppProps = {
  copySelection: () => Promise<SelectionCopyResult>;
  hasCopyableSelection: () => boolean;
  options: TuiOptions;
  onExit: (code: number) => void;
};

export function TuiApp({
  copySelection,
  hasCopyableSelection,
  onExit,
  options,
}: TuiAppProps): React.ReactElement {
  // Startup sentinels are diagnostics, not user-visible transcript messages.
  const initialResult = options.initialResult;
  const initialModelSetupRequired =
    initialResult?.modelSetupRequired ?? options.modelSetupRequired ?? false;
  const initialLocale = options.locale ?? "en-US";
  const initialCopy = getOrvletCopy(initialLocale).tui;
  useTuiThemeSync(options);
  const [messages, setMessages] = useState<Message[]>(() =>
    initialResult
      ? appendAgentResult([], initialResult, { workspaceDirectory: options.workspaceDirectory })
      : [],
  );
  const getLastResponse = useLastAgentResponse(messages);
  const [draft, setDraftState] = useState(options.initialDraft ?? "");
  const { draftAttachmentsRef, setDraftAttachments } = useDraftAttachments();
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState(initialResult?.mode ?? options.initialMode ?? "build");
  const [model, setModel] = useState(initialResult?.model ?? options.initialModel ?? "unknown");
  const [thoughtLevel, setThoughtLevel] = useState(
    initialResult?.thoughtLevel ?? options.initialThoughtLevel ?? "",
  );
  const [locale, setLocale] = useState(initialLocale);
  const [lastEvent, setLastEvent] = useState("idle");
  const [lastError, setLastError] = useState<string | undefined>();
  const copy = useMemo(() => getOrvletCopy(locale), [locale]);
  const [modelSetupRequired, setModelSetupRequired] = useState(initialModelSetupRequired);
  const [status, setStatus] = useState(
    initialResult?.selection?.prompt ??
      (initialModelSetupRequired
        ? initialCopy.modelSetupRequired.status
        : initialCopy.status.ready),
  );
  const [statusDetails, setStatusDetails] = useState<string[]>([]);
  const [traceId, setTraceId] = useState<string | undefined>();
  const [activeTurnId, setActiveTurnId] = useState<TurnId | undefined>();
  const [contextUsage, setContextUsage] = useState<ContextUsage>({});
  const [cacheStats, setCacheStats] = useState<CacheStats | undefined>();
  const [usage, setUsage] = useState<ModelUsageSummary | undefined>();
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [networkRequests, setNetworkRequests] = useState<NetworkRequest[]>([]);
  const [modifiedFiles, setModifiedFiles] = useState<ModifiedFileStat[]>([]);
  const [liveModelText, setLiveModelText] = useState("");
  const { heading: reasoningHeading, handle: reasoningHeadingHandle } = useReasoningHeading();
  const [queuedInputs, setQueuedInputs] = useState<QueuedInput[]>([]);
  const [selection, setSelection] = useState<SelectionState | undefined>(() =>
    createSelectionState(initialResult?.selection),
  );
  const [slashSelection, setSlashSelection] = useState<SlashSelectionState | undefined>();
  const [approvalQueue, setApprovalQueue] = useState<ApprovalPrompt[]>([]);
  const [inputCursorToEndVersion, setInputCursorToEndVersion] = useState(options.initialDraft ? 1 : 0);
  const workflowRuns = useTuiWorkflowRuns({ copy: copy.tui, options, setMessages });
  const sidebar = useSidebarController();
  const subagents = useSubagents(options);

  const abortControllerRef = useRef<AbortController | undefined>(undefined);
  const draftRef = useRef(options.initialDraft ?? "");
  const inputEditorRef = useRef<PromptInputEditor | null>(null);
  const inputHistoryIndexRef = useRef(0);
  const inputHistoryDraftAttachmentsRef = useRef<DraftAttachment[] | undefined>(undefined);
  const inputHistoryDraftRef = useRef<string | undefined>(undefined);
  const nextAttachmentIdRef = useRef(1);
  const assistantMessageIdsByToolCallIdRef = useRef(new Map<string, string>());
  const modifiedFileToolCallIdsRef = useRef(new Set<string>());
  const toolNamesByIdRef = useRef(new Map<string, string>());
  const prefs = useTuiPreferencesController(options, { approvalsWaiting: approvalQueue.length, inputWaiting: approvalQueue[0]?.questionState !== undefined, abortControllerRef, busy, model, effort: thoughtLevel, mode, contextUsed: contextUsage.contextUsed, contextWindow: contextUsage.contextWindow, lastError, setStatus, setStatusDetails });

  const slashCommands = options.slashCommands ?? [];
  const [effortOptions, setEffortOptions] = useState<NonNullable<TuiOptions["effortOptions"]>>(
    () => initialResult?.effortOptions ?? options.effortOptions ?? [],
  );
  const effortCommand = useEffortCommandController(draft, effortOptions);
  const modelCommand = useModelCommandController(draft, options);
  const modeCommand = useModeCommandController(draft);

  const { filteredSlashCommands, setDraftValue, resolveSubmittedText } = useTuiComposerBindings({
    draft,
    slashCommands,
    slashSelection,
    draftRef,
    setDraftState,
    setDraftAttachments,
    inputHistoryIndexRef,
    inputHistoryDraftAttachmentsRef,
    inputHistoryDraftRef,
    effortCommand,
    modelCommand,
    modeCommand,
    setSlashSelection,
  });

  const clearedDraft = useClearedDraftSlot(); const warnings = useWarnings(setStatus, { ...(options.preferences?.warnings ? { initial: options.preferences.warnings } : {}), ...(options.saveWarnings ? { save: options.saveWarnings } : {}) });
  const baseApplyResult = useTuiApplyResult({
    fallback: { locale, modelSetupRequired, mode, model },
    modifiedFileToolCallIds: modifiedFileToolCallIdsRef.current,
    setActiveTurnId,
    setCacheStats,
    setContextUsage,
    setEffortOptions,
    setLastEvent,
    setLiveModelText,
    setLocale,
    setModelSetupRequired,
    setMessages,
    setMode,
    setModel,
    setModelOptions: modelCommand.setModelOptions,
    setModifiedFiles,
    setNetworkRequests,
    setQueuedInputs,
    setSelection,
    setStatus,
    setThoughtLevel,
    setTodos,
    setTraceId,
    setUsage,
    workspaceDirectory: options.workspaceDirectory,
  });

  const { applyResult: applyBoundResult, observeSessionEvent } = useTuiPreferenceBindings(prefs, baseApplyResult, subagents.onEvent);
  const applyResult = useSessionSwitchClearsSlot(applyBoundResult, clearedDraft, warnings.reset);

  const applySessionEvent = useSessionEventApplier({
    subscribeSessionEvents: options.subscribeSessionEvents,
    observeSessionEvent, observeWarning: warnings.observe,
    copy: copy.tui,
    getMainSessionId: options.getMainSessionId,
    setActiveTurnId,
    setCacheStats,
    setContextUsage,
    setLastError,
    setLastEvent,
    setLiveModelText,
    setMessages,
    setModel,
    setThoughtLevel,
    setModifiedFiles,
    setNetworkRequests,
    setQueuedInputs,
    setStatus, reasoningHeading: reasoningHeadingHandle,
    setTodos,
    setUsage,
    setWorkflowMirror: workflowRuns.setMirror,
    assistantMessageIdsByToolCallId: assistantMessageIdsByToolCallIdRef.current,
    modifiedFileToolCallIds: modifiedFileToolCallIdsRef.current,
    toolNamesById: toolNamesByIdRef.current,
    workspaceDirectory: options.workspaceDirectory,
  });

  const requestPermission = useMemo(
    () => createTuiPermissionRequester({ setApprovalQueue, setStatus }),
    [],
  );

  const submitValue = useSubmitValue({
    activeTurnId,
    applyResult,
    applySessionEvent,
    busy,
    draftAttachmentsRef,
    hasQueuedInputs: queuedInputs.length > 0,
    emptyPromptStatus: copy.tui.input.typePrompt,
    messageInsertIndex: messages.length,
    options,
    requestPermission,
    resolveSubmittedText,
    resolveSubmittedModel: (value) => modelCommand.selectedOption(value)?.ref,
    setBusy,
    setDraftAttachments,
    setDraftValue,
    setLastError,
    setLiveModelText,
    setMessages,
    setQueuedInputs,
    setSelection,
    setSlashSelection,
    setStatus,
    setStatusDetails,
    turnRef: abortControllerRef,
  });

  // A prompt queued on the startup screen is submitted once, through the normal submit path
  // (specs/tui.md, "Typing while the TUI starts").
  const initialDraftSubmittedRef = useRef(false);
  useEffect(() => {
    if (initialDraftSubmittedRef.current) return;
    initialDraftSubmittedRef.current = true;
    const initialDraft = options.initialDraft;
    if (options.submitInitialDraft && initialDraft?.trim()) void submitValue(initialDraft);
  }, [options.initialDraft, options.submitInitialDraft, submitValue]);

  const pasteClipboardImage = useClipboardImagePaste({
    abortControllerRef,
    busy,
    getDraftValue: () => draftRef.current,
    inputEditorRef,
    nextAttachmentIdRef,
    options,
    setDraftAttachments,
    setDraftValue,
    setStatus,
    setStatusDetails,
  });

  const { recallNextInput, recallPreviousInput } = useInputHistory({
    copy: copy.tui,
    draftAttachmentsRef,
    draftRef,
    inputHistoryDraftAttachmentsRef,
    inputHistoryDraftRef,
    inputHistoryIndexRef,
    nextAttachmentIdRef,
    options,
    setDraftAttachments,
    setDraftState,
    setDraftValue,
    setInputCursorToEndVersion,
    setSlashSelection,
    setStatus,
    setStatusDetails,
  });

  const fileMentions = useFileMentionController({
    busy,
    draft,
    editorRef: inputEditorRef,
    listWorkspacePathSuggestions: options.listWorkspacePathSuggestions,
    nextAttachmentIdRef,
    setDraftAttachments,
    setDraftValue,
    setSlashSelection,
    setStatus,
  });

  const transcriptSearch = useTranscriptSearch(messages);
  const pasteClipboardText = useClipboardTextPaste({
    readClipboardText: options.readClipboardText,
    editorRef: inputEditorRef,
    setDraftValue,
    setStatus,
  });
  const copyCurrentSelection = useSelectionCopy({
    copy: copy.tui.copy,
    copySelection,
    hasCopyableSelection,
    setStatus,
    setStatusDetails,
  });
  const switchMode = useTuiModeSwitcher({
    mode,
    setMode,
    setModeHandler: options.setMode,
    setStatus,
  });

  const v508 = useTuiV508Wiring({
    clearedDraft, warnings, options, prefs, draftRef, draftAttachmentsRef, nextAttachmentIdRef, setDraftValue,
    setDraftAttachments, setInputCursorToEndVersion, setStatus, submitValue,
    waitingForUser: approvalQueue.length > 0 || Boolean(selection), busy, getLastResponse,
    runs: {
      searchTranscript: () => transcriptSearch.open(),
      copySelection: () => void copyCurrentSelection(),
      pasteImage: () => void pasteClipboardImage(),
      switchMode: () => void switchMode(),
      toggleSidebar: sidebar.toggleSidebar,
      toggleSidebarSection: sidebar.toggleSidebarSection,
    },
  });

  useTuiKeyboardControls({
    readOnlyView: subagents.selected ? { back: subagents.back } : undefined,
    abortControllerRef,
    approvalQueue,
    busy,
    copyCurrentSelection,
    effortSelection: effortCommand.selection,
    filteredEffortOptions: effortCommand.filteredOptions,
    filteredSlashCommands,
    filteredModeOptions: modeCommand.filteredOptions,
    filteredModelOptions: modelCommand.filteredOptions,
    handleFileMentionKey: fileMentions.handleKey,
    onExit,
    pasteClipboardImage,
    recallNextInput,
    recallPreviousInput,
    draftValue: draft,
    inputHistoryActive: inputHistoryDraftRef.current !== undefined,
    messages,
    modelSelection: modelCommand.selection,
    modeSelection: modeCommand.selection,
    selection,
    setApprovalQueue,
    setDraftAttachments,
    setDraftValue,
    setEffortSelection: effortCommand.setSelection,
    setModelSelection: modelCommand.setSelection,
    setModeSelection: modeCommand.setSelection,
    setSelection,
    setSlashSelection,
    setStatus,
    slashSelection,
    submitValue: v508.submitValue,
    switchMode,
    workflowExpansion: workflowRuns.expansion,
    toggleSidebar: sidebar.toggleSidebar,
    toggleSidebarSection: sidebar.toggleSidebarSection,
    preferences: prefs, editorRef: inputEditorRef, transcriptSearch, v508: v508.keyControls,
  });

  return React.createElement(AppView, {
    v508: v508.view,
    transcriptSearch,
    pasteClipboardText,
    subagents,
    toggleSidebar: sidebar.toggleSidebar,
    activeTurnId,
    approvalQueue,
    busy, reasoningHeading: busy ? reasoningHeading : undefined,
    cacheStats,
    contextUsage,
    copy: copy.tui,
    copyCurrentSelection,
    draft,
    editorRef: inputEditorRef,
    inputCursorToEndVersion,
    lastError,
    lastEvent,
    modelSetupRequired,
    liveModelText,
    mode,
    model,
    messages,
    modifiedFiles,
    networkRequests,
    options,
    queuedInputs,
    selection,
    fileMention: fileMentions.state,
    setDraftValue,
    sidebarLayout: sidebar.layout,
    sidebarSections: sidebar.sections,
    effortOptions: effortCommand.filteredOptions,
    effortSelection: effortCommand.selection,
    modelOptions: modelCommand.filteredOptions,
    modelSelection: modelCommand.selection,
    modeOptions: modeCommand.filteredOptions,
    modeSelection: modeCommand.selection,
    slashCommands: filteredSlashCommands,
    slashSelection,
    status,
    statusDetails,
    submitValue: v508.submitValue,
    thoughtLevel,
    todos,
    toggleSidebarSection: sidebar.toggleSidebarSection,
    traceId,
    terminalWidth: sidebar.terminalWidth,
    usage,
    workflowCardsByToolCallId: workflowRuns.cardsByToolCallId,
    expandedWorkflowRunIds: workflowRuns.expandedRunIds,
    preferencesController: prefs,
  });
}
