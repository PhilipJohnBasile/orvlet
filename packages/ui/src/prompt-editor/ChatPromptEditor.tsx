/* oxlint-disable eslint(max-lines) -- The entry point synchronizes Lexical, pull, and toolbar plugins at the same time; do not delete the component for now. */
// Input display shell: pure props component, no store/context dependency; mention panel passed via enableMentionPanel and forwarded.
import type {
  KeyboardEventHandler,
  DragEventHandler,
  FormEventHandler,
  MutableRefObject,
  ReactNode,
} from "react";
import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { TID_CHAT_SEND_BUTTON } from "@orvlet/shared";
import { ArrowUpIcon, Hand, XIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { cn } from "@/components/lib/utils.js";
import {
  LexicalChatInput,
  type ChatComposerPasteEvent,
  type LexicalChatInputHandle,
} from "@/LexicalChatInput.js";
import type { PromptClipboardCallbacks } from "@/mentions/PromptClipboardPlugin.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import {
  hasWorkspaceFileDragPayload,
  readWorkspaceFileDragPayload,
} from "@/lib/workspaceFileDrag.js";
import { appendWorkspaceFileMentionToComposer } from "@/lib/workspaceFileComposer.js";
import { usePromptEditorDragState } from "@/prompt-editor/usePromptEditorDragState.js";
import { ChatPromptActionMenu } from "@/prompt-editor/ChatPromptActionMenu.js";
import { useComposerToolbarFit } from "@/prompt-editor/useComposerToolbarFit.js";

function runAfterFrame(callback: () => void) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(callback);
    return;
  }
  callback();
}

export function ChatPromptEditor({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  taskId,
  skillCatalogSessionId,
  initialValue,
  syncInitialValueOnMount = true,
  placeholder,
  disabled = false,
  disabledReason,
  submitting = false,
  submitDisabled = false,
  allowSubmitWhenEmpty = false,
  enterSubmits = true,
  submitLabel,
  cancelLabel,
  showMentionButton = false,
  showSlashButton = false,
  enableWorkspaceFileDrop = false,
  enableExternalFileDrop = false,
  isDraggingOver = false,
  dragAttachmentHint,
  topContent,
  footerContent,
  leadingActions,
  attachmentAction,
  extraAddActions,
  betweenCancelAndSubmitAction,
  submitControl,
  inputTestId,
  submitTestId,
  cancelTestId,
  inputApiRef,
  onModeSwitchContainerChange,
  triggerPanelContainer,
  promptHistory,
  className,
  shellClassName,
  compactPlaceholder = false,
  onChange,
  onSubmit,
  onModifiedSubmit,
  onCancel,
  onFocus,
  onWhiteboardMentionSelected,
  onPaste,
  v508,
  onDragOver,
  onDragLeave,
  onDrop,
  excludedSlashCommandNames,
  appSlashCommands,
  externalAgent,
  enableMentionPanel,
  selectedModelId,
  modelSelectionView,
  onModelOverrideSelected,
  onSideChatReferenceSelected,
  onBrowserTabSelected,
  onBuildCopySnapshot,
  onPasteSnapshot,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string | null;
  /** Only for the Composer Skill catalog; can prewarm the session while drafting. */
  skillCatalogSessionId?: string | null;
  initialValue?: string;
  syncInitialValueOnMount?: boolean;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  submitting?: boolean;
  submitDisabled?: boolean;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits?: boolean;
  submitLabel: string;
  cancelLabel?: string;
  showMentionButton?: boolean;
  showSlashButton?: boolean;
  enableWorkspaceFileDrop?: boolean;
  enableExternalFileDrop?: boolean;
  isDraggingOver?: boolean;
  dragAttachmentHint?: string;
  topContent?: ReactNode;
  footerContent?: ReactNode;
  leadingActions?: ReactNode;
  extraAddActions?: ComponentProps<typeof ChatPromptActionMenu>["extraAddActions"];
  attachmentAction?: {
    label: string;
    onSelect: () => void;
    testId?: string;
    menuItemTestId?: string;
  };
  /** Dedicated to inline editing: fixed insert as the second action between cancellation and main submission. */
  betweenCancelAndSubmitAction?: ReactNode;
  submitControl?: ReactNode;
  inputTestId?: string;
  submitTestId?: string;
  cancelTestId?: string;
  inputApiRef?: MutableRefObject<LexicalChatInputHandle | null>;
  onModeSwitchContainerChange?: (container: HTMLSpanElement | null) => void;
  triggerPanelContainer?: HTMLElement | null;
  promptHistory?: readonly string[];
  className?: string;
  shellClassName?: string;
  compactPlaceholder?: boolean;
  onChange?: (value: string) => void;
  // Suitable for: returning false means the business layer rejected/deferred this submission; Lexical does not reset itself (the draft is retained).
  onSubmit: (value: string) => boolean | void;
  onModifiedSubmit?: (value: string) => boolean | void;
  onCancel?: () => void;
  onFocus?: () => void;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  onPaste?: (event: ChatComposerPasteEvent) => void;
  /** specs/composer-v508-draft-history-quote-paste.md (passed to LexicalChatInput). */
  v508?: import("./ComposerV508Plugins.js").ComposerV508Extensions;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
  excludedSlashCommandNames?: readonly string[];
  /** App-local layer slide command (passed to LexicalChatInput). */
  appSlashCommands?: readonly AppSlashCommand[];
  /** The task binding's announced external-agent commands (row 3096, passed to LexicalChatInput). */
  externalAgent?: import("@/external-agents/externalAgentComposerCatalog.js").ExternalAgentComposerCatalog;
  /** Mention panel toggle (passed to LexicalChatInput). */
  enableMentionPanel?: boolean;
  /** The model the composer sends to (row 2781: file mention tokenizer). */
  selectedModelId?: string;
  modelSelectionView?: import("@orvlet/services").ModelSelectionView | null;
  onModelOverrideSelected?: (override: import("@/v4/composer/modelMentionOverride.js").ComposerModelOverride) => void;
  onSideChatReferenceSelected?: (reference: import("@/lib/sideChatReference.js").SideChatReferenceAttachment) => void;
  onBrowserTabSelected?: (tab: import("@/mentions/userBrowserMentions.js").UserBrowserTabMention) => void;
} & PromptClipboardCallbacks) {
  const { intl } = useOrvletIntl();
  const toolbarRef = useComposerToolbarFit();
  const internalInputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const resolvedInputApiRef = inputApiRef ?? internalInputApiRef;
  const [internalTriggerPanelContainer, setInternalTriggerPanelContainer] =
    useState<HTMLDivElement | null>(null);
  const resolvedTriggerPanelContainer = triggerPanelContainer ?? internalTriggerPanelContainer;
  const latestTextRef = useRef(initialValue ?? "");
  const hasSyncedInitialValueRef = useRef(false);
  const {
    externalFileDragging,
    internalDragging,
    setExternalFileDragging,
    setInternalDragging,
    setWorkspaceFileDragging,
    workspaceFileDragging,
  } = usePromptEditorDragState({
    enableExternalFileDrop,
    enableWorkspaceFileDrop,
  });
  const actionMenuTitle = intl.formatMessage({
    id: "chat.composer.actionMenu",
  });
  const workspaceFileDragHint = intl.formatMessage({
    id: "chat.composer.workspaceFileDragHint",
  });
  const hasActionMenu = Boolean(attachmentAction) || showMentionButton || showSlashButton;

  useEffect(() => {
    if (!syncInitialValueOnMount) {
      return;
    }
    if (initialValue === undefined) {
      return;
    }
    if (hasSyncedInitialValueRef.current) {
      return;
    }
    hasSyncedInitialValueRef.current = true;

    latestTextRef.current = initialValue;
    runAfterFrame(() => {
      // When restoring the external-level input state, the updated value is passed in, but Lexical's internal text will not automatically follow props.
      // Normal typing also updates the input prop. You must first compare the current editor text to avoid programmatically rewriting the editor on every character.
      if (resolvedInputApiRef.current?.getMarkdown() === initialValue) {
        return;
      }
      resolvedInputApiRef.current?.setText(initialValue);
    });
  }, [initialValue, resolvedInputApiRef, syncInitialValueOnMount]);

  const handleTextChange = useCallback(
    (value: string) => {
      latestTextRef.current = value;
      onChange?.(value);
    },
    [onChange],
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      event.preventDefault();
      onSubmit(
        resolvedInputApiRef.current?.getSubmitMarkdown?.() ??
          resolvedInputApiRef.current?.getMarkdown() ??
          latestTextRef.current,
      );
    },
    [onSubmit, resolvedInputApiRef],
  );

  const handleKeyDown: KeyboardEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      if (event.key !== "Escape" || !onCancel || submitting) {
        return;
      }

      // When a dialog is mounted via React Portal, the Esc event to close the window will continue to propagate along the component tree.
      // Reaching the editor form; the popup window has consumed this interaction, so it can no longer cancel message editing along with it.
      if (
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) {
        return;
      }

      // Interaction note: The user message editor is a temporary editor; Esc should behave the same as clicking cancel, so the keyboard flow can exit quickly.
      event.preventDefault();
      onCancel();
    },
    [onCancel, submitting],
  );

  const handleEditorSubmit = useCallback(
    // Adjusted: the business-layer return value passed in (false = do not reset the editor; the draft is retained),
    // The return value will always be empty on the Enter path.
    (value: string) => onSubmit(value),
    [onSubmit],
  );

  const handleDragOver: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const hasWorkspaceFilePayload =
        enableWorkspaceFileDrop && hasWorkspaceFileDragPayload(event.dataTransfer);
      if (hasWorkspaceFilePayload) {
        // During browser dragover, usually only dataTransfer.types is exposed; the content of getData is not guaranteed to be readable.
        // Before the full payload Judgment, resulting in the editing input box drop Available but hover The state is not bright.
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setWorkspaceFileDragging(true);
        setInternalDragging(true);
        return;
      }
      if (enableExternalFileDrop && Array.from(event.dataTransfer.types).includes("Files")) {
        setExternalFileDragging(true);
      }

      onDragOver?.(event);
    },
    [enableExternalFileDrop, enableWorkspaceFileDrop, onDragOver],
  );

  const handleDragLeave: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const nextTarget = event.relatedTarget;
      if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
        return;
      }

      setInternalDragging(false);
      onDragLeave?.(event);
    },
    [onDragLeave],
  );

  const handleDrop: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const workspaceFilePayload = enableWorkspaceFileDrop
        ? readWorkspaceFileDragPayload(event.dataTransfer)
        : null;
      if (workspaceFilePayload) {
        // file tree The drawing is not the system file, it cannot go to the attachment branch;
        // It is transformed into and @ The document is consistent mention, avoid contenteditable Insert the pure text.
        event.preventDefault();
        // The user message editor is embedded ChatView drop target Inner; after consumption, the bubble must stop
        // Otherwise the same mention It will also be re-accepted by the bottom master input box.
        event.stopPropagation();
        setInternalDragging(false);
        setWorkspaceFileDragging(false);
        const currentMarkdown = resolvedInputApiRef.current?.getMarkdown() ?? latestTextRef.current;
        appendWorkspaceFileMentionToComposer({
          inputApiRef: resolvedInputApiRef,
          currentMarkdown,
          payload: workspaceFilePayload,
          workspacePath,
          workspaceIdentity,
          onTextChange: handleTextChange,
        });
        return;
      }

      setInternalDragging(false);
      setWorkspaceFileDragging(false);
      setExternalFileDragging(false);
      onDrop?.(event);
    },
    [
      enableWorkspaceFileDrop,
      handleTextChange,
      onDrop,
      resolvedInputApiRef,
      workspaceIdentity,
      workspacePath,
    ],
  );

  // file tree To get into the editing box is mention Add, not the attachment.
  // It is used separately workspace file The document, and from the start of the draw the event is lighting the state of placing, avoiding the need to over There is feedback in the input box.
  const isWorkspaceFileDropActive = workspaceFileDragging || internalDragging;
  const isExternalFileDropActive = externalFileDragging || isDraggingOver;
  const draggingOverlayHint = isWorkspaceFileDropActive
    ? workspaceFileDragHint
    : isExternalFileDropActive
      ? dragAttachmentHint
      : undefined;

  return (
    <form onSubmit={handleSubmit} onKeyDown={handleKeyDown} className={cn("relative", className)}>
      {triggerPanelContainer ? null : (
        <div
          ref={setInternalTriggerPanelContainer}
          className="absolute inset-x-0 bottom-full z-20"
        />
      )}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "relative flex flex-col gap-2 overflow-hidden rounded-2xl border border-control-border bg-card px-2.5 py-2.5 shadow-sm transition-[border-color,box-shadow,background-color] duration-150 hover:border-control-border-hover has-[[contenteditable=true]:focus-visible]:border-input-border has-[[contenteditable=true]:focus-visible]:shadow-md has-[[contenteditable=true]:focus-visible]:outline-2 has-[[contenteditable=true]:focus-visible]:outline-offset-1 has-[[contenteditable=true]:focus-visible]:outline-ring",
          shellClassName,
          // Last, so an active drop target's brand edge wins over a caller's quiet shell border.
          (isWorkspaceFileDropActive || isExternalFileDropActive) &&
            "border-brand bg-input-focused inset-ring-1 inset-ring-brand",
        )}
      >
        {draggingOverlayHint ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-accent/55 backdrop-blur-sm">
            <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
              <Hand className="size-4 text-foreground" />
              <span>{draggingOverlayHint}</span>
            </div>
          </div>
        ) : null}

        {topContent}
        <LexicalChatInput
          placeholder={placeholder}
          disabled={disabled}
          submitDisabled={submitDisabled}
          allowSubmitWhenEmpty={allowSubmitWhenEmpty}
          enterSubmits={enterSubmits}
          onSubmit={handleEditorSubmit}
          onModifiedSubmit={onModifiedSubmit}
          onChange={handleTextChange}
          onFocus={onFocus}
          triggerPanelContainer={resolvedTriggerPanelContainer}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          taskId={taskId}
          skillCatalogSessionId={skillCatalogSessionId}
          inputTestId={inputTestId}
          editorApiRef={resolvedInputApiRef}
          promptHistory={promptHistory}
          compactPlaceholder={compactPlaceholder}
          onWhiteboardMentionSelected={onWhiteboardMentionSelected}
          onPaste={onPaste}
          v508={v508}
          excludedSlashCommandNames={excludedSlashCommandNames}
          appSlashCommands={appSlashCommands}
          externalAgent={externalAgent}
          enableMentionPanel={enableMentionPanel}
          selectedModelId={selectedModelId}
          modelSelectionView={modelSelectionView}
          onModelOverrideSelected={onModelOverrideSelected}
          onSideChatReferenceSelected={onSideChatReferenceSelected}
          onBrowserTabSelected={onBrowserTabSelected}
          onBuildCopySnapshot={onBuildCopySnapshot}
          onPasteSnapshot={onPasteSnapshot}
        />
        <div
          ref={toolbarRef}
          className="group/toolbar flex items-end gap-3 data-[composer-stacked=true]:flex-col data-[composer-stacked=true]:items-stretch data-[composer-stacked=true]:gap-2"
        >
          <div
            className="flex min-w-0 flex-1 items-center group-data-[composer-stacked=true]/toolbar:flex-none"
            data-composer-leading-actions
          >
            <div
              className="flex shrink-0 items-center gap-0.5 group-data-[composer-stacked=true]/toolbar:w-full group-data-[composer-stacked=true]/toolbar:max-w-full group-data-[composer-stacked=true]/toolbar:flex-wrap"
              data-composer-leading-content
            >
              {hasActionMenu ? (
                <ChatPromptActionMenu
                  actionMenuTitle={actionMenuTitle}
                  excludedSlashCommandNames={excludedSlashCommandNames}
                  attachmentAction={attachmentAction}
                  extraAddActions={extraAddActions}
                  disabled={disabled}
                  disabledReason={disabledReason}
                  inputApiRef={resolvedInputApiRef}
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  sessionId={taskId}
                  container={resolvedTriggerPanelContainer}
                  showPlugins={enableMentionPanel !== false}
                />
              ) : null}
              {/* permissions/The choice has been done leadingActions Before the action menu rendering, the constant order is contrary to the product standard.*/}
              {leadingActions}
              {onModeSwitchContainerChange ? (
                <span ref={onModeSwitchContainerChange} className="flex shrink-0 items-center" />
              ) : null}
            </div>
          </div>
          <div
            className="ml-auto flex max-w-full shrink-0 items-center justify-end gap-1.5 group-data-[composer-stacked=true]/toolbar:w-full group-data-[composer-stacked=true]/toolbar:flex-wrap"
            data-composer-trailing-actions
          >
            {onCancel && cancelLabel ? (
              <ControlHintTooltip title={cancelLabel} shortcut="Esc">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-lg"
                  onClick={onCancel}
                  disabled={submitting}
                  data-testid={cancelTestId}
                  aria-label={cancelLabel}
                >
                  <XIcon className="size-4" />
                  <span className="sr-only">{cancelLabel}</span>
                </Button>
              </ControlHintTooltip>
            ) : null}
            {betweenCancelAndSubmitAction}
            {submitControl ?? (
              <ControlHintTooltip title={submitLabel} shortcut={enterSubmits ? "Enter" : undefined}>
                <Button
                  type="submit"
                  size="icon-md"
                  disabled={submitDisabled}
                  data-testid={submitTestId ?? TID_CHAT_SEND_BUTTON}
                  aria-label={submitLabel}
                  className="gap-1 rounded-lg bg-primary text-ui-base text-primary-foreground hover:bg-primary/90 disabled:border disabled:border-input-border disabled:bg-transparent disabled:text-foreground-subtlest disabled:opacity-100"
                >
                  {submitting ? <Spinner className="size-4" /> : <ArrowUpIcon className="size-4" />}
                  <span className="sr-only">{submitLabel}</span>
                </Button>
              </ControlHintTooltip>
            )}
          </div>
        </div>
        {footerContent}
      </div>
    </form>
  );
}
