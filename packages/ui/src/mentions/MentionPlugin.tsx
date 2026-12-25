/* eslint-disable max-lines */
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { OrvletProvider } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { createPortal } from "react-dom";
import { AtSign, PaletteIcon, WandSparkles } from "lucide-react";
import {
  $createTextNode,
  BLUR_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_LOW,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
} from "lexical";
import { useOrvletIntl } from "../i18n/IntlProvider.js";
import {
  extractActivePromptInputTrigger,
  getActivePromptInputTokenTailLength,
  getPromptInputTriggerSignature,
  type ActivePromptInputTrigger,
} from "../lib/promptInputTriggers.js";
import { ContextMentionOptionContent } from "@/mentions/components/ContextMentionOptionContent.js";
import { PluginMentionOptionContent } from "@/mentions/components/PluginMentionOptionContent.js";
import {
  MentionPanel,
  type MentionPanelOption,
  type MentionPanelSection,
} from "./components/MentionPanel.js";
import {
  buildVisibleMentionGroups,
  hasMentionQuery,
  MENTION_DEFAULT_GROUP_PREVIEW_LIMIT,
  MENTION_FILES_ONLY_DEFAULT_PREVIEW_LIMIT,
  type MentionResultGroup,
} from "./mentionSearch.js";
import {
  getMentionPanelGroupOrder,
  getSessionMentionWorkspaceScope,
  type MentionPanelGroupId,
} from "./mentionPanelRouting.js";
import { $createPromptMentionNode } from "./nodes/PromptMentionNode.js";
import { normalizeFileMentionMode } from "@orvlet/shared/file-mention-mode";
import { useSettings } from "@/hooks/useSettingService.js";
import { useFileMentionProvider } from "./providers/fileMentionProvider.js";
import { usePluginsMentionProvider } from "./providers/pluginsMentionProvider.js";
import { useContextMentionProvider } from "./providers/contextMentionProvider.js";
import { useSessionsMentionProvider } from "./providers/sessionsMentionProvider.js";
import { usePullRequestMentionProvider } from "./providers/pullRequestMention.js";
import { useSkillsMentionProvider } from "./providers/skillsMentionProvider.js";
import { useWhiteboardMentionProvider } from "./providers/whiteboardMentionProvider.js";
import { useUserBrowserTabsMentionProvider } from "./providers/userBrowserTabsMentionProvider.js";
import type { UserBrowserTabMention } from "./userBrowserMentions.js";
import type { MentionItem } from "./mentionTypes.js";
import {
  getActivePromptInputTokenReplacementRange,
  reconcileActivePromptInputTokenSnapshot,
  type ActivePromptInputTokenSnapshot,
} from "./activePromptInputToken.js";
import { getCurrentTextNodeSelection } from "./mentionHelpers.js";
import {
  buildExternalAgentSkillItems,
  isExternalAgentSkillItemId,
} from "@/external-agents/externalAgentComposerCatalog.js";
import { filterMentionItemsWithOptions } from "./mentionSearch.js";
import {
  buildModelMentionItems,
  isModelMentionQuery,
} from "./providers/modelMentionProvider.js";
import {
  buildSideChatMentionItems,
  isSideChatMentionQuery,
} from "./providers/sideChatMentionProvider.js";
import {
  createSideChatReferenceAttachment,
  subscribeActiveSideChats,
  type SideChatReferenceAttachment,
} from "@/lib/sideChatReference.js";
import type { ComposerModelOverride } from "@/v4/composer/modelMentionOverride.js";

interface MentionPluginProps {
  container?: HTMLElement | null;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Existing session id; null/undefined = new draft, which determines the plugin group catalog permission. */
  sessionId?: string | null;
  disabled?: boolean;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  /** Workspace model selection view used by `@model` per-message mentions. */
  modelSelectionView?: ModelSelectionView | null;
  /** Called when the user picks a `@model` mention (attaches chip, never sends). */
  onModelOverrideSelected?: (override: ComposerModelOverride) => void;
  /** Called when the user picks a `@side-chat` mention (attaches chip, never sends). */
  onSideChatReferenceSelected?: (reference: SideChatReferenceAttachment) => void;
  /** Called when the user picks an open browser tab mention (attaches title + URL chip, never sends). */
  onBrowserTabSelected?: (tab: UserBrowserTabMention) => void;
  /** The task binding's announced `$` commands (row 3096); they join the existing skill panel. */
  externalAgent?: import("@/external-agents/externalAgentComposerCatalog.js").ExternalAgentComposerCatalog;
}

function getWrappedMentionIndex(currentIndex: number, delta: number, itemCount: number): number {
  if (itemCount <= 0) {
    return 0;
  }

  // The mention panel's up/down key navigation clamps to the head/tail at the boundaries.
  // This is modeled as a cycle, ensuring the key can jump from the first to the last and from the last to the first.
  return (currentIndex + delta + itemCount) % itemCount;
}

/**
 * On top of cycle navigation, the option is disabled (V1 conflict with a plugin of the same name).
 * In that case, the Enter/Tab guard will refuse to enter the disabled option.
 */
function getNextEnabledMentionIndex(
  currentIndex: number,
  delta: number,
  items: ReadonlyArray<Pick<MentionItem, "disabled">>,
): number {
  if (items.length === 0) {
    return 0;
  }
  let next = getWrappedMentionIndex(currentIndex, delta, items.length);
  for (let step = 0; step < items.length; step++) {
    if (!items[next]?.disabled) {
      return next;
    }
    next = getWrappedMentionIndex(next, delta >= 0 ? 1 : -1, items.length);
  }
  return currentIndex;
}

/**
 * When the candidate list first appears or is updated by grouping, the selected element is aggregated into the option item.
 * Reason: a conflicting plugin may occupy flatItems[0]; if 0 is selected,
 * the first Enter/Tab on the disabled option returns to the editor's default behavior instead of continuing keyboard navigation.
 */
function coerceEnabledMentionIndex(
  currentIndex: number,
  items: ReadonlyArray<Pick<MentionItem, "disabled">>,
): number {
  if (items.length === 0) {
    return 0;
  }
  const boundedIndex = Math.min(Math.max(currentIndex, 0), items.length - 1);
  if (!items[boundedIndex]?.disabled) {
    return boundedIndex;
  }
  const firstEnabledIndex = items.findIndex((item) => !item.disabled);
  return firstEnabledIndex >= 0 ? firstEnabledIndex : boundedIndex;
}

/**
 * IME: if composition is frozen (not displayed), the @ panel recalculates; intermediate letters are treated as a query and filtered for one round,
 * the panel flickers and intermediate results are wrong. After composition is submitted, Lexical sends another update to complete the recalculation.
 * Android exception: with Chrome + Gboard, Latin words use composition too (compositionend only at the whole word plus space),
 * so freezing makes the phone web @ panel lose literal filtering; therefore Android keeps real-time recalculation.
 */
function shouldFreezeMentionRecalcWhileComposing(isComposing: boolean, userAgent: string): boolean {
  return isComposing && !/Android/i.test(userAgent);
}

export function MentionPlugin({
  workspacePath,
  workspaceIdentity,
  sessionId,
  provider,
  container,
  disabled = false,
  onWhiteboardMentionSelected,
  modelSelectionView,
  onModelOverrideSelected,
  onSideChatReferenceSelected,
  onBrowserTabSelected,
  externalAgent,
}: MentionPluginProps & { provider: OrvletProvider }) {
  const [editor] = useLexicalComposerContext();
  const { intl } = useOrvletIntl();
  const [activeTrigger, setActiveTrigger] = useState<ActivePromptInputTrigger | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const dismissedSignatureRef = useRef<string | null>(null);
  const activeSignatureRef = useRef<string | null>(null);
  const activeTokenRef = useRef<ActivePromptInputTokenSnapshot | null>(null);
  const activeQuery = activeTrigger?.query ?? "";
  // Candidate filters scan a large workspace on the render thread; the entry box and search share the same query
  // Fast typing/removal would make every keystroke incur the search cost synchronously; deferred query only delays the candidates
  // Do not delay the editor token, trigger, or final insert, so the input is always in sync and the result eventually narrows to the latest query.
  const deferredActiveQuery = useDeferredValue(activeQuery);
  const hasActiveQuery = hasMentionQuery(activeQuery);
  const activeSignature = useMemo(
    () => getPromptInputTriggerSignature(activeTrigger),
    [activeTrigger],
  );
  const isOpen =
    !disabled &&
    (activeTrigger?.trigger === "@" ||
      activeTrigger?.trigger === "$" ||
      activeTrigger?.trigger === "#");
  const isContextTrigger = activeTrigger?.trigger === "@";
  const isSessionTrigger = activeTrigger?.trigger === "#";
  const isSkillTrigger = activeTrigger?.trigger === "$";

  // Fix: the @ panel used to be split into two layers, causing the user to enter a query and then confirm again
  // Instead of "start searching only after pressing Enter", it is now a single-level grouped panel: as soon as the query changes, each group's results are shown directly.
  const skillsResult = useSkillsMentionProvider(
    workspacePath,
    workspaceIdentity,
    sessionId ?? null,
    provider,
    deferredActiveQuery,
    isOpen && isSkillTrigger,
    false,
    intl.formatMessage({ id: "chat.mention.skills.empty" }),
    intl.formatMessage({ id: "chat.mention.skills.title" }),
  );
  // Row 3096: `$`-prefixed commands from the task's bound external agent join the skill panel.
  // A local skill with the same name keeps its existing behavior and the agent's duplicate is not
  // shown, so selecting a visible item never executes a different capability than it names.
  const agentSkillItems = useMemo(() => {
    const localNames = new Set(
      skillsResult.items.map((item) => item.value.trim().toLowerCase()),
    );
    const items = buildExternalAgentSkillItems(externalAgent).filter(
      (item) => !localNames.has(item.value.trim().toLowerCase()),
    );
    return filterMentionItemsWithOptions(items, deferredActiveQuery, { requireQuery: false });
  }, [deferredActiveQuery, externalAgent, skillsResult.items]);
  const { settings: mentionSettings } = useSettings();
  const fileMentionDefaultMode = normalizeFileMentionMode(mentionSettings?.fileMentionDefaultMode);
  const fileDefaultPreviewLimit = !hasActiveQuery
    ? MENTION_FILES_ONLY_DEFAULT_PREVIEW_LIMIT
    : MENTION_DEFAULT_GROUP_PREVIEW_LIMIT;
  const fileResult = useFileMentionProvider(
    workspacePath,
    workspaceIdentity,
    deferredActiveQuery,
    isOpen && isContextTrigger,
    intl.formatMessage({ id: "chat.mention.files.empty" }),
    intl.formatMessage({ id: "chat.mention.files.title" }),
    fileDefaultPreviewLimit,
    fileMentionDefaultMode,
  );
  const whiteboardResult = useWhiteboardMentionProvider(
    workspacePath,
    workspaceIdentity,
    deferredActiveQuery,
    isOpen && isContextTrigger && Boolean(onWhiteboardMentionSelected),
    intl.formatMessage({ id: "chat.mention.whiteboards.empty" }),
    intl.formatMessage({ id: "chat.mention.whiteboards.title" }),
  );
  const pullRequestsResult = usePullRequestMentionProvider(
    workspacePath,
    workspaceIdentity,
    deferredActiveQuery,
    isOpen && isSessionTrigger,
    {
      emptyText: intl.formatMessage({ id: "chat.mention.pullRequests.empty" }),
      title: intl.formatMessage({ id: "chat.mention.pullRequests.title" }),
    },
  );
  const sessionsResult = useSessionsMentionProvider(
    provider,
    workspacePath,
    workspaceIdentity,
    deferredActiveQuery,
    isOpen && (isContextTrigger || isSessionTrigger),
    getSessionMentionWorkspaceScope(activeTrigger?.trigger),
    intl.formatMessage({ id: "chat.mention.sessions.empty" }),
    intl.formatMessage({ id: "chat.mention.sessions.title" }),
  );
  // Plugins subject: the new draft (sessionId=null) reads the workspace
  // Current catalog: a Session already reads the session-owned Colded catalog; the conflict is that the provider forbids it.
  const pluginsResult = usePluginsMentionProvider(
    workspacePath,
    workspaceIdentity,
    sessionId ?? null,
    deferredActiveQuery,
    isOpen && isContextTrigger,
    intl.formatMessage({ id: "chat.mention.plugins.empty" }),
    intl.formatMessage({ id: "chat.mention.plugins.title" }),
  );

  const resourceDescription = useCallback(
    (server: string) => intl.formatMessage({ id: "chat.mention.context.resource" }, { server }),
    [intl],
  );
  const contextLabels = useMemo(
    () => ({
      diffLabel: intl.formatMessage({ id: "chat.mention.context.diff" }),
      diffDescription: intl.formatMessage({ id: "chat.mention.context.diffDescription" }),
      commitLabel: intl.formatMessage({ id: "chat.mention.context.commit" }),
      commitDescription: intl.formatMessage({ id: "chat.mention.context.commitDescription" }),
      branchDiffLabel: intl.formatMessage({ id: "chat.mention.context.branchDiff" }),
      branchDiffDescription: intl.formatMessage({ id: "chat.mention.context.branchDiffDescription" }),
      diagnosticsLabel: intl.formatMessage({ id: "chat.mention.context.diagnostics" }),
      diagnosticsDescription: intl.formatMessage({ id: "chat.mention.context.diagnosticsDescription" }),
      symbolsLabel: intl.formatMessage({ id: "chat.mention.context.symbols" }),
      symbolsDescription: intl.formatMessage({ id: "chat.mention.context.symbolsDescription" }),
      ruleLabel: intl.formatMessage({ id: "chat.mention.context.rule" }),
      ruleDescription: intl.formatMessage({ id: "chat.mention.context.ruleDescription" }),
      resourceDescription,
      emptyText: intl.formatMessage({ id: "chat.mention.context.empty" }),
      title: intl.formatMessage({ id: "chat.mention.context.title" }),
    }),
    [intl, resourceDescription],
  );
  const contextResult = useContextMentionProvider(
    workspacePath,
    workspaceIdentity,
    sessionId ?? null,
    deferredActiveQuery,
    isOpen && isContextTrigger,
    contextLabels,
  );
  const browserTabsResult = useUserBrowserTabsMentionProvider(
    deferredActiveQuery,
    isOpen && isContextTrigger && Boolean(onBrowserTabSelected),
  );

  // Subscribe to active side chats so `@side-chat` mentions stay live without polling.
  const activeSideChatVersion = useSyncExternalStore(
    subscribeActiveSideChats,
    () =>
      buildSideChatMentionItems({
        workspacePath,
        workspaceIdentity,
        parentSessionId: sessionId ?? null,
        query: "",
      })
        .map((item) => `${item.id}:${item.label}`)
        .join("|"),
    () => "",
  );

  const modelAndSideChatItems = useMemo(() => {
    if (!isOpen || !isContextTrigger) return [] as MentionItem[];
    const items: MentionItem[] = [];
    if (onModelOverrideSelected && (isModelMentionQuery(deferredActiveQuery) || !deferredActiveQuery.trim())) {
      const modelItems = buildModelMentionItems(modelSelectionView, deferredActiveQuery);
      items.push(...(isModelMentionQuery(deferredActiveQuery) ? modelItems : modelItems.slice(0, 3)));
    }
    if (
      onSideChatReferenceSelected &&
      (isSideChatMentionQuery(deferredActiveQuery) || !deferredActiveQuery.trim())
    ) {
      items.push(
        ...buildSideChatMentionItems({
          workspacePath,
          workspaceIdentity,
          parentSessionId: sessionId ?? null,
          query: deferredActiveQuery,
        }),
      );
    }
    return items;
  }, [
    activeSideChatVersion,
    deferredActiveQuery,
    isContextTrigger,
    isOpen,
    modelSelectionView,
    onModelOverrideSelected,
    onSideChatReferenceSelected,
    sessionId,
    workspaceIdentity,
    workspacePath,
  ]);

  const panelGroups = useMemo<MentionResultGroup<MentionItem>[]>(() => {
    const groupsById = {
      context: {
        id: "context",
        title: contextResult.title,
        items: [...modelAndSideChatItems, ...browserTabsResult.items, ...contextResult.items],
        loading: contextResult.loading || browserTabsResult.loading,
        errorText: null,
        emptyText: contextResult.emptyText,
      },
      files: {
        id: "files",
        title: fileResult.title,
        items: fileResult.items,
        loading: fileResult.loading,
        errorText: fileResult.error?.message ?? null,
        emptyText: fileResult.emptyText,
      },
      plugins: {
        id: "plugins",
        title: pluginsResult.title,
        items: pluginsResult.items,
        loading: pluginsResult.loading,
        errorText: pluginsResult.error?.message ?? null,
        emptyText: pluginsResult.emptyText,
      },
      pullRequests: {
        id: "pullRequests",
        title: pullRequestsResult.title,
        items: pullRequestsResult.items,
        loading: pullRequestsResult.loading,
        errorText: null,
        emptyText: pullRequestsResult.emptyText,
      },
      sessions: {
        id: "sessions",
        title: sessionsResult.title,
        items: sessionsResult.items,
        loading: sessionsResult.loading,
        errorText: sessionsResult.error?.message ?? null,
        emptyText: sessionsResult.emptyText,
      },
      skills: {
        id: "skills",
        title: skillsResult.title,
        items: [...agentSkillItems, ...skillsResult.items],
        // The bound agent's skills do not depend on the local skill catalog: keep them visible
        // while that catalog loads or fails (row 3096).
        loading: skillsResult.loading && agentSkillItems.length === 0,
        errorText: agentSkillItems.length === 0 ? skillsResult.error?.message ?? null : null,
        emptyText: skillsResult.emptyText,
      },
      whiteboards: {
        id: "whiteboards",
        title: whiteboardResult.title,
        items: whiteboardResult.items,
        loading: whiteboardResult.loading,
        errorText: whiteboardResult.error?.message ?? null,
        emptyText: whiteboardResult.emptyText,
      },
    } satisfies Record<MentionPanelGroupId, MentionResultGroup<MentionItem>>;

    // Product restrictions: @ is fixed to Plugin → file → Dialog → Canvas; the old # / $ panels continue to work.
    // The original group provider. Only the lookup entry order is changed; the candidate's canonical markdown itself is unchanged.
    return buildVisibleMentionGroups(
      getMentionPanelGroupOrder(activeTrigger?.trigger).map((groupId) => groupsById[groupId]),
    );
  }, [
    agentSkillItems,
    browserTabsResult.items,
    browserTabsResult.loading,
    modelAndSideChatItems,
    contextResult.emptyText,
    contextResult.items,
    contextResult.loading,
    contextResult.title,
    fileResult.emptyText,
    fileResult.error,
    fileResult.items,
    fileResult.loading,
    fileResult.title,
    activeTrigger?.trigger,
    pullRequestsResult.emptyText,
    pullRequestsResult.items,
    pullRequestsResult.loading,
    pullRequestsResult.title,
    pluginsResult.emptyText,
    pluginsResult.error,
    pluginsResult.items,
    pluginsResult.loading,
    pluginsResult.title,
    sessionsResult.emptyText,
    sessionsResult.error,
    sessionsResult.items,
    sessionsResult.loading,
    sessionsResult.title,
    whiteboardResult.emptyText,
    whiteboardResult.error,
    whiteboardResult.items,
    whiteboardResult.loading,
    whiteboardResult.title,
    skillsResult.emptyText,
    skillsResult.error,
    skillsResult.items,
    skillsResult.loading,
    skillsResult.title,
  ]);

  const flatItems = useMemo(() => panelGroups.flatMap((group) => group.items), [panelGroups]);

  const panelSections = useMemo<MentionPanelSection[]>(
    () =>
      panelGroups.map((group) => ({
        id: group.id,
        title: group.title,
        options: group.items.map<MentionPanelOption>((item) => ({
          id: item.id,
          label: item.displayLabel ?? item.label,
          description: item.description,
          // Conflict Plugin The option is not available, but the panel is visible but not selectively, and the reason is displayed in the line ( V1 fail closed).
          disabled: item.disabled,
          disabledReason: item.disabledReason,
          // @ Only before the panel label/description Your own file line, leading to the icon, file name and route display
          // In the entrance box mention token It is unified. here is unification fileDisplay, Let the panel and token Use the same set of documents.
          content:
            item.category === "files" ? (
              <ContextMentionOptionContent item={item} workspacePath={workspacePath} />
            ) : item.category === "skills" ? (
              <span className="min-w-0 flex flex-1 items-center gap-2">
                {/* skills The candidate needs to keep the main information density consistent with the command category,
                    Keep the symbol here + The name of the main document, then press the description to the weak information on the right side, instead of adding the second line. */}
                <WandSparkles className="size-3.5 shrink-0 text-foreground" />
                <span className="shrink-0 whitespace-nowrap text-ui-base font-medium text-foreground">
                  {item.label}
                </span>
                <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
                  {item.description}
                </span>
              </span>
            ) : item.category === "whiteboards" ? (
              <span className="min-w-0 flex flex-1 items-center gap-2">
                <PaletteIcon className="size-3.5 shrink-0 text-foreground" />
                <span className="shrink-0 whitespace-nowrap text-ui-base font-medium text-foreground">
                  {item.label}
                </span>
                <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
                  {intl.formatMessage(
                    { id: "chat.mention.whiteboards.strokeCount" },
                    { count: item.description },
                  )}
                </span>
              </span>
            ) : item.category === "sessions" ? (
              <ContextMentionOptionContent item={item} workspacePath={workspacePath} />
            ) : item.category === "plugins" ? (
              <PluginMentionOptionContent item={item} />
            ) : item.category === "context" ? (
              <span className="min-w-0 flex flex-1 items-center gap-2">
                <AtSign className="size-3.5 shrink-0 text-foreground" />
                <span className="shrink-0 whitespace-nowrap text-ui-base font-medium text-foreground">
                  {item.displayLabel ?? item.label}
                </span>
                <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
                  {item.description}
                </span>
              </span>
            ) : undefined,
        })),
        loading: group.loading,
        loadingText: intl.formatMessage({
          id: "chat.mention.category.loading",
        }),
        errorText: group.errorText,
        emptyText: group.emptyText,
      })),
    [intl, panelGroups, workspacePath],
  );

  useEffect(() => {
    activeSignatureRef.current = activeSignature;
  }, [activeSignature]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [activeSignature]);

  useEffect(() => {
    setSelectedIndex((current) => coerceEnabledMentionIndex(current, flatItems));
  }, [flatItems]);

  useEffect(() => {
    if (!disabled) {
      return;
    }

    setActiveTrigger(null);
    setSelectedIndex(0);
    activeTokenRef.current = null;
  }, [disabled]);

  useEffect(() => {
    return editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState }) => {
      if (
        shouldFreezeMentionRecalcWhileComposing(
          editor.isComposing(),
          typeof navigator === "undefined" ? "" : navigator.userAgent,
        )
      ) {
        return;
      }
      editorState.read(() => {
        if (disabled) {
          activeTokenRef.current = null;
          setActiveTrigger(null);
          return;
        }

        const selectionState = getCurrentTextNodeSelection();
        if (!selectionState) {
          activeTokenRef.current = null;
          dismissedSignatureRef.current = null;
          setActiveTrigger(null);
          return;
        }

        const nextActiveToken = reconcileActivePromptInputTokenSnapshot(
          activeTokenRef.current,
          selectionState,
          dirtyElements.size === 0 && dirtyLeaves.size === 0,
        );
        if (
          !nextActiveToken ||
          (nextActiveToken.trigger !== "@" &&
            nextActiveToken.trigger !== "$" &&
            nextActiveToken.trigger !== "#")
        ) {
          activeTokenRef.current = null;
          dismissedSignatureRef.current = null;
          setActiveTrigger(null);
          return;
        }
        activeTokenRef.current = nextActiveToken;

        const nextSignature = getPromptInputTriggerSignature(nextActiveToken);
        if (
          dismissedSignatureRef.current !== null &&
          dismissedSignatureRef.current !== nextSignature
        ) {
          dismissedSignatureRef.current = null;
        }

        if (dismissedSignatureRef.current === nextSignature) {
          setActiveTrigger(null);
          return;
        }

        setActiveTrigger((current) => {
          if (
            current?.trigger === nextActiveToken.trigger &&
            current.query === nextActiveToken.query
          ) {
            return current;
          }

          return {
            query: nextActiveToken.query,
            trigger: nextActiveToken.trigger,
          };
        });
      });
    });
  }, [disabled, editor]);

  const insertMentionItem = useCallback(
    (item: MentionItem) => {
      if (
        (item.data?.modelOverride && onModelOverrideSelected) ||
        (item.data?.sideChatReference && onSideChatReferenceSelected) ||
        (item.data?.browserTab && onBrowserTabSelected)
      ) {
        editor.update(() => {
          const selectionState = getCurrentTextNodeSelection();
          if (!selectionState) return;
          const snapshotRange = getActivePromptInputTokenReplacementRange(
            activeTokenRef.current,
            selectionState,
          );
          const activeMentionTrigger = snapshotRange
            ? activeTokenRef.current
            : extractActivePromptInputTrigger(selectionState.textBeforeCursor);
          if (!activeMentionTrigger || activeMentionTrigger.trigger !== "@") return;
          const tokenStart =
            snapshotRange?.start ??
            selectionState.cursorOffset - activeMentionTrigger.query.length - 1;
          const tokenEnd =
            snapshotRange?.end ??
            selectionState.cursorOffset +
              getActivePromptInputTokenTailLength(
                activeMentionTrigger,
                selectionState.textAfterCursor,
                [item.label, item.value, item.markdown],
              );
          selectionState.selection.setTextNodeRange(
            selectionState.node,
            tokenStart,
            selectionState.node,
            tokenEnd,
          );
          selectionState.selection.insertText("");
        });
        dismissedSignatureRef.current = null;
        activeTokenRef.current = null;
        setActiveTrigger(null);
        setSelectedIndex(0);
        if (item.data?.modelOverride && onModelOverrideSelected) {
          onModelOverrideSelected({
            ...item.data.modelOverride,
            selection: {
              providerId: item.data.modelOverride.providerId,
              modelId: item.data.modelOverride.modelId,
            },
          });
        } else if (item.data?.sideChatReference && onSideChatReferenceSelected) {
          onSideChatReferenceSelected(
            createSideChatReferenceAttachment({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              parentSessionId: item.data.sideChatReference.parentSessionId,
              childSessionId: item.data.sideChatReference.childSessionId,
              title: item.data.sideChatReference.title,
              summary: item.data.sideChatReference.summary,
            }),
          );
        } else if (item.data?.browserTab && onBrowserTabSelected) {
          onBrowserTabSelected(item.data.browserTab);
        }
        requestAnimationFrame(() => {
          editor.focus();
        });
        return;
      }

      if (item.category === "whiteboards" && onWhiteboardMentionSelected) {
        editor.update(() => {
          const selectionState = getCurrentTextNodeSelection();
          if (!selectionState) {
            return;
          }

          const snapshotRange = getActivePromptInputTokenReplacementRange(
            activeTokenRef.current,
            selectionState,
          );
          const activeMentionTrigger = snapshotRange
            ? activeTokenRef.current
            : extractActivePromptInputTrigger(selectionState.textBeforeCursor);
          if (
            !activeMentionTrigger ||
            (activeMentionTrigger.trigger !== "@" && activeMentionTrigger.trigger !== "$")
          ) {
            return;
          }

          const tokenStart =
            snapshotRange?.start ??
            selectionState.cursorOffset - activeMentionTrigger.query.length - 1;
          const tokenEnd =
            snapshotRange?.end ??
            selectionState.cursorOffset +
              getActivePromptInputTokenTailLength(
                activeMentionTrigger,
                selectionState.textAfterCursor,
                [item.label, item.value, item.markdown],
              );
          selectionState.selection.setTextNodeRange(
            selectionState.node,
            tokenStart,
            selectionState.node,
            tokenEnd,
          );
          selectionState.selection.insertText("");
        });

        dismissedSignatureRef.current = null;
        activeTokenRef.current = null;
        setActiveTrigger(null);
        setSelectedIndex(0);
        void onWhiteboardMentionSelected(item.value);
        requestAnimationFrame(() => {
          editor.focus();
        });
        return;
      }

      editor.update(() => {
        const selectionState = getCurrentTextNodeSelection();
        if (!selectionState) {
          return;
        }

        const snapshotRange = getActivePromptInputTokenReplacementRange(
          activeTokenRef.current,
          selectionState,
        );
        const activeMentionTrigger = snapshotRange
          ? activeTokenRef.current
          : extractActivePromptInputTrigger(selectionState.textBeforeCursor);
        if (
          !activeMentionTrigger ||
          (activeMentionTrigger.trigger !== "@" &&
            activeMentionTrigger.trigger !== "$" &&
            activeMentionTrigger.trigger !== "#")
        ) {
          return;
        }

        const tokenStart =
          snapshotRange?.start ??
          selectionState.cursorOffset - activeMentionTrigger.query.length - 1;
        const tokenEnd =
          snapshotRange?.end ??
          selectionState.cursorOffset +
            getActivePromptInputTokenTailLength(
              activeMentionTrigger,
              selectionState.textAfterCursor,
              [item.label, item.value, item.markdown],
            );
        selectionState.selection.setTextNodeRange(
          selectionState.node,
          tokenStart,
          selectionState.node,
          tokenEnd,
        );
        if (isExternalAgentSkillItemId(item.id)) {
          // Row 3096: an external agent's skill is plain draft text; it is not a local skill file
          // and must not acquire a skill chip's path or execution capability.
          selectionState.selection.insertText(`$${item.value} `);
          return;
        }
        const trailingWhitespace = $createTextNode(" ");
        selectionState.selection.insertNodes([
          $createPromptMentionNode({
            id: item.id,
            category: item.category,
            label: item.label,
            value: item.value,
            markdown: item.markdown,
            description: item.description,
            data: item.data,
          }),
          trailingWhitespace,
        ]);
        trailingWhitespace.selectEnd();
      });

      dismissedSignatureRef.current = null;
      activeTokenRef.current = null;
      setActiveTrigger(null);
      setSelectedIndex(0);
      requestAnimationFrame(() => {
        editor.focus();
      });
    },
    [
      editor,
      onBrowserTabSelected,
      onModelOverrideSelected,
      onSideChatReferenceSelected,
      onWhiteboardMentionSelected,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const selectOption = useCallback(
    (index: number) => {
      const nextItem = flatItems[index];
      if (!nextItem) {
        return false;
      }
      // Prohibited Options (the same name conflict) Plugin)Not included: Keyboard Enter/Tab With the mouse click all go here united reject.
      if (nextItem.disabled) {
        return false;
      }

      insertMentionItem(nextItem);
      return true;
    },
    [flatItems, insertMentionItem],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (flatItems.length === 0) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        setSelectedIndex((prev) => getNextEnabledMentionIndex(prev, 1, flatItems));
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (flatItems.length === 0) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        setSelectedIndex((prev) => getNextEnabledMentionIndex(prev, -1, flatItems));
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (!selectOption(selectedIndex)) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => {
        if (!selectOption(selectedIndex)) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        event?.preventDefault();
        event?.stopPropagation();

        dismissedSignatureRef.current = activeSignatureRef.current;
        setActiveTrigger(null);
        setSelectedIndex(0);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    // Note: First to note blur Automatically shut down the logic, easy to observe panel Practical behavior during the focus exchange.
    // Now only remove the way of “deep is disappearing” Esc / Selected by / trigger The logic of unfunction and closure remains.
    const unregisterBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        dismissedSignatureRef.current = null;
        activeTokenRef.current = null;
        setActiveTrigger(null);
        setSelectedIndex(0);
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );

    return () => {
      unregisterDown();
      unregisterUp();
      unregisterEnter();
      unregisterTab();
      unregisterEscape();
      unregisterBlur();
    };
  }, [editor, flatItems, isOpen, selectOption, selectedIndex]);

  const panelTitle = intl.formatMessage({ id: "chat.mention.title" });
  const panelDescription = hasActiveQuery
    ? ""
    : activeTrigger?.trigger === "#"
      ? intl.formatMessage({ id: "chat.mention.sessions.searchHint" })
      : activeTrigger?.trigger === "$"
        ? intl.formatMessage({ id: "chat.mention.skills.searchHint" })
        : intl.formatMessage({ id: "chat.mention.searchHint" });
  const panelEmptyText = hasActiveQuery
    ? intl.formatMessage({ id: "chat.mention.emptyResults" })
    : "";

  if (!isOpen || !container) {
    return null;
  }

  return createPortal(
    <MentionPanel
      title={panelTitle}
      description={panelDescription}
      trigger={activeTrigger?.trigger ?? "@"}
      sections={panelSections}
      emptyText={panelEmptyText}
      selectedIndex={selectedIndex}
      hasActiveQuery={hasActiveQuery}
      onSelect={selectOption}
    />,
    container,
  );
}
