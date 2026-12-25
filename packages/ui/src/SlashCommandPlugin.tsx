/* eslint-disable max-lines -- The Lexical slash trigger/panel/keyboard navigation behaves like a protocol state machine, so oxfmt is a bit over after 400 lines. */
/**
 * SlashCommandPlugin — Lexical trigger panel plugins
 *
 * Handles `/` slash commands and subagents in the panel:
 * 1. `/` directly shows the Orvlet Agent's real-time slash commands, plus the available subagents
 * 2. The panel is rendered via portal into an independent layer above the input area, covering the message area once opened
 * 3. Supports closing with Esc, moving the selection with Enter / Tab, and fuzzy search following the input
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OrvletProvider } from "@orvlet/shared";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { createPortal } from "react-dom";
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
import { useSubagents } from "@/hooks/useSubagents.js";
import { useSkills } from "@/hooks/useSkills.js";
import { buildSlashApplyMentionPayload } from "@/lib/slashApplyMentionPayload.js";
import { toast } from "@/components/ui/toast.js";
import { $draftSkillChipNames, skillChainAdmission, TOO_MANY_SKILLS_MESSAGE } from "@/prompt-editor/skillChain.js";
import { filterSkillsForProvider } from "@/lib/skillSourceFilter.js";
import { useOrvletIntl } from "./i18n/IntlProvider.js";
import { useSlashCommands } from "./hooks/useSlashCommands.js";
import {
  buildExternalAgentCommandSuggestions,
  isExternalAgentCommandSuggestionId,
} from "./external-agents/externalAgentComposerCatalog.js";
import { $createPromptMentionNode } from "./mentions/nodes/PromptMentionNode.js";
import {
  extractActivePromptInputTrigger,
  filterPromptInputSuggestions,
  getActivePromptInputTokenTailLength,
  getBestPromptInputSuggestionIndex,
  getPromptInputTriggerSignature,
  type ActivePromptInputTrigger,
  type PromptInputSuggestionItem,
} from "./lib/promptInputTriggers.js";
import { MentionPanel } from "./mentions/components/MentionPanel.js";
import {
  buildAppSlashCommandSuggestions,
  buildSkillSuggestions,
  buildSubagentSuggestions,
  buildSlashSuggestions,
  getTextAroundCursor,
  isAppSlashCommandSuggestion,
  isMcpSkillSuggestion,
  normalizeSlashCommandValue,
  type SlashCommandPluginProps,
  APP_SLASH_QUERY_SUFFIX,
} from "./slashCommandHelpers.js";
import { useSlashCommandMentionPanelSections } from "./slashCommandPanelSections.js";
import { getCurrentTextNodeSelection } from "./mentions/mentionHelpers.js";
import {
  getActivePromptInputTokenReplacementRange,
  reconcileActivePromptInputTokenSnapshot,
  type ActivePromptInputTokenSnapshot,
} from "./mentions/activePromptInputToken.js";
import { shouldSlashPanelProcessUpdate } from "./lib/slashPanelUpdateFilter.js";

export function SlashCommandPlugin({
  workspacePath,
  workspaceIdentity,
  sessionId,
  provider,
  container,
  disabled = false,
  excludedCommandNames,
  appCommands,
  externalAgent,
}: SlashCommandPluginProps & { provider: OrvletProvider }) {
  const [editor] = useLexicalComposerContext();
  const { intl, locale } = useOrvletIntl();
  const [activeTrigger, setActiveTrigger] = useState<ActivePromptInputTrigger | null>(null);
  // slashCommands for a remote workspace are stored under workspaceIdentity.
  // Only here does workspacePath fall back to the path, so it displays when the Orvlet Agent received available_commands_update but the `/` panel is empty.
  const commands = useSlashCommands(workspacePath, workspaceIdentity);
  const {
    agents,
    loading: subagentsLoading,
    error: subagentsError,
  } = useSubagents(workspacePath, provider, workspaceIdentity);
  const {
    skills,
    mcpSlashSkills,
    loading: skillsLoading,
    error: skillsError,
  } = useSkills({
    workspacePath,
    workspaceIdentity,
    sessionId: sessionId ?? null,
    enabled: !disabled && activeTrigger?.trigger === "/",
  });
  const [selectedIndex, setSelectedIndex] = useState(0);
  const dismissedSignatureRef = useRef<string | null>(null);
  const activeSignatureRef = useRef<string | null>(null);
  const activeTokenRef = useRef<ActivePromptInputTokenSnapshot | null>(null);
  // Row 3096: the bound external agent's non-dollar commands are an additional group. The task
  // snapshot is the only source; a binding change removes this list with no local cache.
  const agentCommandSuggestions = useMemo(
    () => buildExternalAgentCommandSuggestions(externalAgent),
    [externalAgent],
  );
  const commandSuggestions = useMemo(() => {
    const externalValues = new Set(agentCommandSuggestions.map((item) => item.value.toLowerCase()));
    const excluded = new Set((excludedCommandNames ?? []).map(normalizeSlashCommandValue));
    const cliSuggestions = buildSlashSuggestions(commands).filter(
      (item) => !excluded.has(item.value) && !externalValues.has(item.value.toLowerCase()),
    );
    // App commands are shown after the CLI catalog is added; the CLI order is preserved to avoid overwriting.
    const cliValues = new Set(cliSuggestions.map((item) => item.value));
    const appSuggestions = buildAppSlashCommandSuggestions(appCommands ?? []).filter(
      (item) => !cliValues.has(item.value) && !excluded.has(item.value) && !externalValues.has(item.value.toLowerCase()),
    );
    return [...cliSuggestions, ...appSuggestions];
  }, [agentCommandSuggestions, appCommands, commands, excludedCommandNames]);
  const subagentSuggestions = useMemo(() => buildSubagentSuggestions(agents), [agents]);
  const skillSuggestions = useMemo(
    () =>
      buildSkillSuggestions(
        filterSkillsForProvider(skills, provider).filter((skill) => skill.enabled),
        locale,
        mcpSlashSkills,
      ),
    [locale, mcpSlashSkills, provider, skills],
  );
  const filteredCommandSuggestions = useMemo(
    () => filterPromptInputSuggestions(commandSuggestions, activeTrigger?.query ?? null),
    [commandSuggestions, activeTrigger?.query],
  );
  const filteredAgentCommandSuggestions = useMemo(
    () => filterPromptInputSuggestions(agentCommandSuggestions, activeTrigger?.query ?? null),
    [agentCommandSuggestions, activeTrigger?.query],
  );
  const filteredSubagentSuggestions = useMemo(
    () => filterPromptInputSuggestions(subagentSuggestions, activeTrigger?.query ?? null),
    [subagentSuggestions, activeTrigger?.query],
  );
  const filteredSkillSuggestions = useMemo(
    () => filterPromptInputSuggestions(skillSuggestions, activeTrigger?.query ?? null),
    [skillSuggestions, activeTrigger?.query],
  );
  // Row 2941: a typed word that matches nothing ends the list with the app commands that can search for it.
  const typedQuery = (activeTrigger?.query ?? "").trim();
  const queryFallbackSuggestions = useMemo(() => {
    if (!typedQuery) return [];
    if (
      filteredCommandSuggestions.length +
        filteredAgentCommandSuggestions.length +
        filteredSkillSuggestions.length +
        filteredSubagentSuggestions.length >
      0
    ) return [];
    return (appCommands ?? [])
      .filter((command) => command.runWithQuery && command.queryDescription)
      .flatMap((command) =>
        buildAppSlashCommandSuggestions([{ ...command, description: command.queryDescription!(typedQuery) }]).map((item) => ({
          ...item,
          id: `${item.id}${APP_SLASH_QUERY_SUFFIX}`,
        })),
      );
  }, [
    appCommands,
    filteredAgentCommandSuggestions.length,
    filteredCommandSuggestions.length,
    filteredSkillSuggestions.length,
    filteredSubagentSuggestions.length,
    typedQuery,
  ]);
  const commandsWithFallback = useMemo(
    () => [...filteredCommandSuggestions, ...queryFallbackSuggestions],
    [filteredCommandSuggestions, queryFallbackSuggestions],
  );
  const filteredSuggestions = useMemo(
    () => [
      ...commandsWithFallback,
      ...filteredAgentCommandSuggestions,
      ...filteredSkillSuggestions,
      ...filteredSubagentSuggestions,
    ],
    [
      commandsWithFallback,
      filteredAgentCommandSuggestions,
      filteredSkillSuggestions,
      filteredSubagentSuggestions,
    ],
  );
  const activeSignature = useMemo(
    () => getPromptInputTriggerSignature(activeTrigger),
    [activeTrigger],
  );
  const isOpen = !disabled && activeTrigger !== null;

  useEffect(() => {
    activeSignatureRef.current = activeSignature;
  }, [activeSignature]);

  useEffect(() => {
    // The panel must preserve the commands/subagents grouping order, but the default keyboard selection cannot be fixed to the first group.
    // For example, with `/rev`, a weak match in the command description may list a subagent group first, leading to an unexpected default subagent selection.
    // Here, the best items are selected by a unified fuzzy score, without changing the panel's grouping display order.
    setSelectedIndex(
      getBestPromptInputSuggestionIndex(filteredSuggestions, activeTrigger?.query ?? null),
    );
  }, [activeSignature, activeTrigger?.query, filteredSuggestions]);

  useEffect(() => {
    setSelectedIndex((current) => {
      if (filteredSuggestions.length === 0) {
        return 0;
      }
      return Math.min(current, filteredSuggestions.length - 1);
    });
  }, [filteredSuggestions.length]);

  useEffect(() => {
    if (!disabled) {
      return;
    }

    setActiveTrigger(null);
    setSelectedIndex(0);
    activeTokenRef.current = null;
  }, [disabled]);

  useEffect(() => {
    return editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState, tags }) => {
      editorState.read(() => {
        // History navigation should not reopen the slash panel,
        // Otherwise the panel registers the arrow-key handler with COMMAND_PRIORITY_CRITICAL, swallowing the subsequent history navigation keys.
        if (!shouldSlashPanelProcessUpdate(tags)) {
          activeTokenRef.current = null;
          setActiveTrigger(null);
          return;
        }

        if (disabled) {
          activeTokenRef.current = null;
          setActiveTrigger(null);
          return;
        }

        const selectionState = getCurrentTextNodeSelection();
        const cursorText = selectionState ?? getTextAroundCursor();
        if (!cursorText) {
          activeTokenRef.current = null;
          dismissedSignatureRef.current = null;
          setActiveTrigger(null);
          return;
        }

        const nextActiveToken = selectionState
          ? reconcileActivePromptInputTokenSnapshot(
              activeTokenRef.current,
              selectionState,
              dirtyElements.size === 0 && dirtyLeaves.size === 0,
            )
          : null;
        const nextActiveTrigger = selectionState
          ? nextActiveToken
          : extractActivePromptInputTrigger(cursorText.textBeforeCursor);
        if (!nextActiveTrigger || nextActiveTrigger.trigger !== "/") {
          activeTokenRef.current = null;
          dismissedSignatureRef.current = null;
          setActiveTrigger(null);
          return;
        }
        activeTokenRef.current = nextActiveToken;

        const nextSignature = getPromptInputTriggerSignature(nextActiveTrigger);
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
            current?.trigger === nextActiveTrigger.trigger &&
            current.query === nextActiveTrigger.query
          ) {
            return current;
          }

          return nextActiveTrigger;
        });
      });
    });
  }, [disabled, editor]);

  const applySuggestion = useCallback(
    (suggestion: PromptInputSuggestionItem) => {
      const appCommand = isAppSlashCommandSuggestion(suggestion)
        ? appCommands?.find((command) => normalizeSlashCommandValue(command.value) === suggestion.value)
        : undefined;
      // An app command with an argument is inserted as text; the composer runs it when sent.
      const insertText = appCommand?.insertText;
      const viaQuery = suggestion.id.endsWith(APP_SLASH_QUERY_SUFFIX);
      const typedAtSelection = typedQuery;
      const isAppCommand = isAppSlashCommandSuggestion(suggestion) && !insertText;
      // Row 3096: the external agent's command is plain draft text, not an Orvlet command mention
      // and not a local execution capability.
      const isExternalAgentCommand = isExternalAgentCommandSuggestionId(suggestion.id);
      // Read now: an update queued from a key command runs later, after this callback returns.
      const admission =
        suggestion.id.startsWith("skill:") || isMcpSkillSuggestion(suggestion)
          ? editor.getEditorState().read(() => skillChainAdmission($draftSkillChipNames(), suggestion.value))
          : "ok";
      const refusal =
        admission === "limit" ? TOO_MANY_SKILLS_MESSAGE : admission === "duplicate" ? "That skill is already in this message." : null;
      editor.update(() => {
        const selectionState = getCurrentTextNodeSelection();
        if (!selectionState) {
          return;
        }

        const snapshotRange = getActivePromptInputTokenReplacementRange(
          activeTokenRef.current,
          selectionState,
        );
        const activeSlashTrigger = snapshotRange
          ? activeTokenRef.current
          : extractActivePromptInputTrigger(selectionState.textBeforeCursor);
        if (!activeSlashTrigger || activeSlashTrigger.trigger !== "/") {
          return;
        }

        const tokenStart =
          snapshotRange?.start ?? selectionState.cursorOffset - activeSlashTrigger.query.length - 1;
        const tokenEnd =
          snapshotRange?.end ??
          selectionState.cursorOffset +
            getActivePromptInputTokenTailLength(
              activeSlashTrigger,
              selectionState.textAfterCursor,
              suggestion.value,
            );
        selectionState.selection.setTextNodeRange(
          selectionState.node,
          tokenStart,
          selectionState.node,
          tokenEnd,
        );

        if (isExternalAgentCommand) {
          selectionState.selection.insertText(`/${suggestion.value} `);
          return;
        }
        if (isAppCommand) {
          // App-level command selection is implemented by removing only the leading `/xxx` token; it is not inserted as a mention and not sent.
          selectionState.selection.removeText();
          return;
        }
        if (insertText) {
          if (/[\r\n]/u.test(insertText)) selectionState.selection.insertRawText(insertText);
          else selectionState.selection.insertText(insertText);
          return;
        }
        // Row 1651: up to six skills per message, each once (decided before this update ran).
        if (refusal) {
          selectionState.selection.removeText();
          return;
        }

        const mentionNode = $createPromptMentionNode(buildSlashApplyMentionPayload(suggestion));
        const trailingWhitespace = $createTextNode(" ");
        selectionState.selection.insertNodes([mentionNode, trailingWhitespace]);
        trailingWhitespace.selectEnd();
      });

      dismissedSignatureRef.current = null;
      activeTokenRef.current = null;
      setActiveTrigger(null);
      setSelectedIndex(0);
      if (refusal) toast(refusal);
      if (isAppCommand) {
        if (viaQuery) appCommand?.runWithQuery?.(typedAtSelection);
        else appCommand?.run();
        return;
      }
      requestAnimationFrame(() => {
        editor.focus();
      });
    },
    [appCommands, editor, typedQuery],
  );

  const selectSuggestion = useCallback(
    (index: number) => {
      const suggestion = filteredSuggestions[index];
      if (!suggestion) {
        return false;
      }

      applySuggestion(suggestion);
      return true;
    },
    [applySuggestion, filteredSuggestions],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (filteredSuggestions.length === 0) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        setSelectedIndex((prev) => Math.min(prev + 1, filteredSuggestions.length - 1));
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (filteredSuggestions.length === 0) {
          return false;
        }

        event?.preventDefault();
        event?.stopPropagation();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (!selectSuggestion(selectedIndex)) {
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
        if (!selectSuggestion(selectedIndex)) {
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

        // If Esc only remembers the query after closing, without distinguishing `/` from `@`, the two triggers with the same query name will push the panel up together.
        // Store the trigger + query signature here, so it reopens only when the token actually changes, and an immediate close is avoided.
        dismissedSignatureRef.current = activeSignatureRef.current;
        setActiveTrigger(null);
        setSelectedIndex(0);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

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
  }, [editor, filteredSuggestions.length, isOpen, selectSuggestion, selectedIndex]);

  const panelTitle = intl.formatMessage({ id: "chat.slash.title" });
  const hasActiveQuery = (activeTrigger?.query ?? "").trim().length > 0;
  const panelDescription = hasActiveQuery
    ? ""
    : intl.formatMessage({ id: "chat.slash.searchHint" });

  const panelSections = useSlashCommandMentionPanelSections(
    intl,
    commands.length + (externalAgent?.commands.length ?? 0),
    commandsWithFallback,
    filteredAgentCommandSuggestions,
    externalAgent?.title,
    filteredSkillSuggestions,
    skillsLoading,
    skillsError,
    filteredSubagentSuggestions,
    subagentsLoading,
    subagentsError,
  );

  if (!isOpen || !container) {
    return null;
  }

  return createPortal(
    <MentionPanel
      title={panelTitle}
      description={panelDescription}
      trigger="/"
      sections={panelSections}
      emptyText=""
      selectedIndex={selectedIndex}
      hasActiveQuery={hasActiveQuery}
      onSelect={selectSuggestion}
    />,
    container,
  );
}
