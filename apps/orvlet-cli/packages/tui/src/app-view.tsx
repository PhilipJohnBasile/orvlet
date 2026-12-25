import type { ModelUsageSummary, TodoItem, TurnId } from "@orvlet/contracts";
import React from "react";
import { SECRETS_REVEAL_WARNING } from "./app-secret-display.js";
import { CTRL_C_EXIT_PROMPT } from "./app-keyboard-helpers.js";
import { palette } from "./app-model.js";
import { wordWrappedLineCount } from "./app-terminal-width.js";
import { ApprovalPanel } from "./app-approval-panel.js";
import {
  actionPanelContentWidthForTerminal,
  AppShell,
  ModelSetupRequiredPanel,
  SlashSuggestionPanel,
} from "./app-components.js";
import { EffortSuggestionPanel } from "./app-effort-suggestion-panel.js";
import { FileMentionPanel } from "./app-file-mention-panel.js";
import type { FileMentionState } from "./app-file-mentions.js";
import { InputPane, type PromptInputEditor } from "./app-input-pane.js";
import { InputActiveStatus } from "./app-input-status.js";
import { useMcpSidebarStatus } from "./app-mcp-status.js";
import { ModeSuggestionPanel } from "./app-mode-suggestion-panel.js";
import { ModelSuggestionPanel } from "./app-model-suggestion-panel.js";
import type {
  ApprovalPrompt,
  CacheStats,
  ContextUsage,
  EffortCommandSelectionState,
  Message,
  ModeCommandSelectionState,
  ModelCommandSelectionState,
  ModifiedFileStat,
  NetworkRequest,
  QueuedInput,
  SelectionState,
  SlashSelectionState,
} from "./app-model.js";
import { QueuedInputPanel } from "./app-queued-inputs.js";
import { SelectionPanel } from "./app-selection-panel.js";
import {
  type SidebarLayout,
  type SidebarSectionExpansion,
  type SidebarSectionId,
} from "./app-sidebar-layout.js";
import { Sidebar } from "./app-sidebar.js";
import { SubagentView } from "./app-subagent-view.js";
import type { SubagentItem, SubagentsController } from "./app-subagents.js";
import { ContentPane } from "./app-transcript-components.js";
import type { TuiWorkflowCard } from "./app-workflow-mirror.js";
import type { TuiEffortOption, TuiModeOption, TuiOptions } from "./types.js";
import { textareaKeyBindings } from "./app-keymap.js";
import type { TuiPreferences } from "./app-preferences.js";
import type { TuiPreferencesController } from "./app-preferences-controller.js";
import { EMPTY_TUI_SESSION_COST } from "./app-session-cost.js";
import type { TuiStatusLineData } from "./app-status-line.js";
import { tuiVimModeLabel } from "./app-vim.js";
import type { TranscriptSearchController } from "./app-transcript-search.js";
import { useScrollToSearchMatch } from "./app-transcript-search-bar.js";
import { V508FooterPet, V508Overlays, type TuiV508View } from "./app-v508-panels.js";
import { useRawScrollback } from "./app-raw-transcript.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

export function AppView(props: {
  v508?: TuiV508View; // specs/tui-v508-terminal-additions.md
  /** Transcript search (specs/tui.md, "Transcript search, copy on select and paste"). */
  transcriptSearch?: TranscriptSearchController;
  /** Right-click paste of clipboard text into the prompt editor. */
  pasteClipboardText?: () => void;
  subagents?: SubagentsController;
  toggleSidebar?: () => boolean;
  activeTurnId?: TurnId;
  approvalQueue: ApprovalPrompt[];
  busy: boolean; reasoningHeading?: string;
  cacheStats?: CacheStats;
  contextUsage: ContextUsage;
  copy: ReturnType<typeof import("@orvlet/i18n").getOrvletCopy>["tui"];
  copyCurrentSelection: () => boolean;
  draft: string;
  editorRef: React.MutableRefObject<PromptInputEditor | null>;
  effortOptions: readonly TuiEffortOption[];
  effortSelection?: EffortCommandSelectionState;
  fileMention?: FileMentionState;
  inputCursorToEndVersion: number;
  lastError?: string;
  lastEvent: string;
  modelSetupRequired: boolean;
  liveModelText: string;
  mode: string;
  modeOptions: readonly TuiModeOption[];
  modeSelection?: ModeCommandSelectionState;
  model: string;
  modifiedFiles: ModifiedFileStat[];
  modelOptions: readonly NonNullable<TuiOptions["modelOptions"]>[number][];
  modelSelection?: ModelCommandSelectionState;
  messages: Message[];
  networkRequests: NetworkRequest[];
  options: TuiOptions;
  queuedInputs?: QueuedInput[];
  selection?: SelectionState;
  setDraftValue: (value: string) => void;
  sidebarLayout: SidebarLayout;
  sidebarSections: SidebarSectionExpansion;
  slashCommands: readonly NonNullable<TuiOptions["slashCommands"]>[number][];
  slashSelection?: SlashSelectionState;
  status: string;
  statusDetails: string[];
  submitValue: (value: string) => void;
  thoughtLevel: string;
  todos: TodoItem[];
  toggleSidebarSection?: (section: SidebarSectionId) => boolean;
  traceId?: string;
  terminalWidth: number;
  usage?: ModelUsageSummary;
  workflowCardsByToolCallId?: ReadonlyMap<string, TuiWorkflowCard>;
  expandedWorkflowRunIds?: ReadonlySet<string>;
  preferencesController?: Pick<TuiPreferencesController, "preferences" | "vim" | "cost" | "statusScript"> &
    Partial<Pick<TuiPreferencesController, "throughput" | "gitStatus">>;
}): React.ReactElement {
  const preferences = props.preferencesController?.preferences;
  const vimMode = preferences?.vimMode && props.preferencesController ? tuiVimModeLabel(props.preferencesController.vim) : undefined;
  const readOnly = Boolean(props.subagents?.selected);
  const handleShellMouseUp = React.useCallback(() => {
    props.copyCurrentSelection();
    if (!readOnly) props.editorRef.current?.focus();
  }, [props.copyCurrentSelection, props.editorRef, readOnly]);
  const pasteClipboardText = props.pasteClipboardText;
  const handleShellMouseDown = React.useCallback(
    (event: { button?: number }) => {
      // Right button (2): paste clipboard text into the prompt editor.
      if (event.button === 2 && !readOnly) pasteClipboardText?.();
    },
    [pasteClipboardText, readOnly],
  );
  const transcriptScrollRef = useScrollToSearchMatch(props.transcriptSearch);
  const actionPanelContentWidth = actionPanelContentWidthForTerminal(
    props.terminalWidth,
    props.sidebarLayout.reservedWidth,
  );
  const mcpStatus = useMcpSidebarStatus(
    props.modelSetupRequired ? undefined : props.options.listMcpServers,
  );
  const transcriptMessages = props.liveModelText
    ? [
        ...props.messages,
        {
          content: props.liveModelText,
          role: "agent" as const,
          streaming: true,
        },
      ]
    : props.messages;
  // Raw scrollback prints complete messages into the terminal's own scrollback (specs/tui-v508-terminal-additions.md).
  useRawScrollback(props.v508?.raw ?? false, transcriptMessages, props.options);

  // Legacy test entry points and embedded calls do not pass queuedInputs; default to empty to avoid the spaces panel interfering when there is no data.
  const queuedInputs = props.queuedInputs ?? [];
  const composerSelection = props.selection?.placement === "composer" ? props.selection : undefined;
  const actionSelection = props.selection && !composerSelection ? props.selection : undefined;
  const sidebar = props.sidebarLayout.visible
    ? h(Sidebar, {
        subagents: props.subagents,
        onOpenSubagent: (item: SubagentItem) => {
          props.subagents?.open(item);
          if (props.sidebarLayout.overlay) props.toggleSidebar?.();
        },
        activeTurnId: props.activeTurnId,
        busy: props.busy,
        cacheStats: props.cacheStats,
        contextUsage: props.contextUsage,
        draft: props.draft,
        lastError: props.lastError,
        lastEvent: props.lastEvent,
        messageCount: transcriptMessages.length,
        mcpStatus,
        mode: props.mode,
        model: props.model,
        modifiedFiles: props.modifiedFiles,
        networkRequests: props.networkRequests,
        onToggleSection: props.toggleSidebarSection,
        sectionExpansion: props.sidebarSections,
        status: props.status,
        statusDetails: props.statusDetails,
        thoughtLevel: props.thoughtLevel,
        todos: props.todos,
        traceId: props.traceId,
        usage: props.usage,
        developerMode: props.options.developerMode,
        version: props.options.version,
        workspaceDirectory: props.options.workspaceDirectory,
        workspaceGitBranch: props.options.workspaceGitBranch,
        copy: props.copy,
      })
    : null;

  return h(
    AppShell,
    { onMouseDown: handleShellMouseDown, onMouseUp: handleShellMouseUp, sidebar, sidebarLayout: props.sidebarLayout },
    readOnly && props.subagents
      ? h(SubagentView, {
          controller: props.subagents,
          copy: props.copy,
          contentWidth: actionPanelContentWidth,
          pendingMain: props.approvalQueue.length > 0 || Boolean(props.selection),
        })
      : null,
    h(
      "box",
      {
        id: "main-conversation-view",
        visible: !readOnly,
        style: { flexDirection: "column", flexGrow: 1, minHeight: 0 },
      },
      h(ContentPane, {
        id: "main-transcript",
        animateEmptyLogo: !props.options.noColor,
        copy: props.copy,
        focused: false,
        messages: transcriptMessages,
        raw: props.v508?.raw ?? false, scrollSpeed: preferences?.scrollSpeed,
        scrollRef: transcriptScrollRef,
        searchMatchRow: props.transcriptSearch?.currentRow,
        terminalWidth: actionPanelContentWidth,
        workflowCardsByToolCallId: props.workflowCardsByToolCallId,
        expandedWorkflowRunIds: props.expandedWorkflowRunIds,
      }),
      h(V508Overlays, { view: props.v508, contentWidth: actionPanelContentWidth, transcriptSearch: props.transcriptSearch }),
      props.status === SECRETS_REVEAL_WARNING ||
      props.statusDetails.includes(props.status) ||
      (!props.sidebarLayout.visible && props.draft.length === 0 && props.status === CTRL_C_EXIT_PROMPT)
        ? h("text", {
            style: { fg: palette.warning, flexShrink: 0, height: wordWrappedLineCount(props.status, actionPanelContentWidth), width: "100%", wrapMode: "word" },
          }, props.status)
        : null,
      props.approvalQueue[0]
        ? h(ApprovalPanel, {
            approval: props.approvalQueue[0],
            contentWidth: actionPanelContentWidth,
          })
        : actionSelection
          ? h(SelectionPanel, {
              contentWidth: actionPanelContentWidth,
              copy: props.copy,
              selection: actionSelection,
            })
          : h(ComposerInputArea, {
              focused: !readOnly,
              busy: props.busy, reasoningHeading: props.reasoningHeading,
              contentWidth: actionPanelContentWidth,
              contextUsage: props.contextUsage,
              copy: props.copy,
              draft: props.draft,
              editorRef: props.editorRef,
              effortOptions: props.effortOptions,
              effortSelection: props.effortSelection,
              fileMention: props.fileMention,
              inputCursorToEndVersion: props.inputCursorToEndVersion,
              modelSetupRequired: props.modelSetupRequired,
              mode: props.mode,
              modeOptions: props.modeOptions,
              modeSelection: props.modeSelection,
              model: props.model,
              modelOptions: props.modelOptions,
              modelSelection: props.modelSelection,
              queuedInputs,
              selection: composerSelection,
              setDraftValue: readOnly ? () => {} : props.setDraftValue,
              slashCommands: props.slashCommands,
              slashSelection: props.slashSelection,
              submitValue: readOnly ? () => {} : props.submitValue,
              thoughtLevel: props.thoughtLevel,
              preferences,
              vimMode,
              statusScript: props.preferencesController?.statusScript,
              statusLineData: {
                model: props.model,
                effort: props.thoughtLevel,
                mode: props.mode,
                contextUsed: props.contextUsage.contextUsed,
                contextWindow: props.contextUsage.contextWindow,
                cost: props.preferencesController?.cost ?? EMPTY_TUI_SESSION_COST,
                throughput: props.preferencesController?.throughput,
                branch: props.options.workspaceGitBranch, git: props.preferencesController?.gitStatus,
              },
            }),
      h(V508FooterPet, { view: props.v508, busy: props.busy, terminalWidth: props.terminalWidth }),
    ),
  );
}

function ComposerInputArea(props: {
  focused?: boolean;
  busy: boolean; reasoningHeading?: string;
  contentWidth: number;
  contextUsage: ContextUsage;
  copy: ReturnType<typeof import("@orvlet/i18n").getOrvletCopy>["tui"];
  draft: string;
  editorRef: React.MutableRefObject<PromptInputEditor | null>;
  effortOptions: readonly TuiEffortOption[];
  effortSelection?: EffortCommandSelectionState;
  fileMention?: FileMentionState;
  inputCursorToEndVersion: number;
  modelSetupRequired: boolean;
  mode: string;
  modeOptions: readonly TuiModeOption[];
  modeSelection?: ModeCommandSelectionState;
  model: string;
  modelOptions: readonly NonNullable<TuiOptions["modelOptions"]>[number][];
  modelSelection?: ModelCommandSelectionState;
  queuedInputs: QueuedInput[];
  selection?: SelectionState;
  setDraftValue: (value: string) => void;
  slashCommands: readonly NonNullable<TuiOptions["slashCommands"]>[number][];
  slashSelection?: SlashSelectionState;
  submitValue: (value: string) => void;
  thoughtLevel: string;
  preferences?: TuiPreferences;
  vimMode?: string;
  statusLineData?: TuiStatusLineData;
  statusScript?: import("./app-status-script.js").TuiStatusScriptDisplay;
}): React.ReactElement {
  return h(
    React.Fragment,
    null,
    props.modelSetupRequired ? h(ModelSetupRequiredPanel, { copy: props.copy }) : null,
    props.fileMention
      ? h(FileMentionPanel, {
          contentWidth: props.contentWidth,
          copy: props.copy,
          state: props.fileMention,
        })
      : null,
    props.selection
      ? h(SelectionPanel, {
          contentWidth: props.contentWidth,
          copy: props.copy,
          selection: props.selection,
        })
      : null,
    props.modelSelection
      ? h(ModelSuggestionPanel, {
          contentWidth: props.contentWidth,
          currentModel: props.model,
          models: props.modelOptions,
          selectedIndex: props.modelSelection.selectedIndex,
        })
      : null,
    props.effortSelection
      ? h(EffortSuggestionPanel, {
          contentWidth: props.contentWidth,
          currentEffort: props.thoughtLevel,
          efforts: props.effortOptions,
          selectedIndex: props.effortSelection.selectedIndex,
        })
      : null,
    props.modeSelection
      ? h(ModeSuggestionPanel, {
          contentWidth: props.contentWidth,
          currentMode: props.mode,
          modes: props.modeOptions,
          selectedIndex: props.modeSelection.selectedIndex,
        })
      : null,
    props.slashSelection
      ? h(SlashSuggestionPanel, {
          contentWidth: props.contentWidth,
          commands: props.slashCommands,
          copy: props.copy,
          selectedIndex: props.slashSelection.selectedIndex,
        })
      : null,
    h(QueuedInputPanel, {
      contentWidth: props.contentWidth,
      copy: props.copy,
      inputs: props.queuedInputs,
    }),
    h(InputPane, {
      busy: props.busy,
      contentWidth: props.contentWidth,
      copy: props.copy,
      editorRef: props.editorRef,
      focused: props.focused ?? true,
      mode: props.mode,
      model: props.model,
      onInput: props.setDraftValue,
      onSubmit: props.submitValue,
      resetCursorToEndVersion: props.inputCursorToEndVersion,
      thoughtLevel: props.thoughtLevel,
      value: props.draft,
      ...(props.preferences
        ? {
            keyBindings: textareaKeyBindings(props.preferences.keymap),
            statusLine: props.preferences.statusLine,
            statusLineData: props.statusLineData,
            statusScript: props.statusScript,
          }
        : {}),
      ...(props.vimMode ? { vimMode: props.vimMode } : {}),
    }),
    h(InputActiveStatus, {
      active: props.busy, reasoningHeading: props.reasoningHeading,
      frozen: props.preferences?.reducedMotion ?? false,
      contentWidth: props.contentWidth,
      contextUsage: props.contextUsage,
      copy: props.copy,
    }),
  );
}
