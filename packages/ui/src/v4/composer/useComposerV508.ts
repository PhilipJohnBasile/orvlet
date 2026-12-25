// The composer side of specs/composer-v508-draft-history-quote-paste.md: the cleared-draft slot with
// attachments (row 1649), prompt-history search sources (row 1671) and the ghost suggestion (row
// 1664) handed to the editor plugins. Renderer memory only.
import { useOptionalServices } from "@/hooks/useServices.js";
import { buildCiteMention } from "@/lib/citeChip.js";
import { buildTaskLinkMention, parseTaskLinkText, taskLinkChipId } from "@/lib/taskLinkChip.js";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { toast } from "@/components/ui/toast.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import type { ComposerV508Extensions } from "@/prompt-editor/ComposerV508Plugins.js";
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import { V4_DRAFT_SCOPE_ROOT } from "@/v4/composer/composerDraftStore.js";
import { requestChatHighlight } from "@/lib/chatHighlightBus.js";
import { listSavedPromptHistoryHits, searchSavedPromptHistory } from "@/lib/promptHistoryStorage.js";
import {
  rankPromptHistory,
  resolveProjectWorkspacePaths,
  type PromptHistoryHit,
  type PromptHistoryScope,
  type RankedPromptHistoryHit,
} from "@/lib/promptHistorySearch.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { insertAtSelection } from "@/prompt-editor/ComposerV508Plugins.js";
import { useSaveAsTemplateStore } from "@/prompt-templates/saveAsTemplateStore.js";
import { deliverComposerAppendAfterNavigation, onComposerQuote } from "./composerQuoteInsert.js";
import {
  clearedDraftSlotKey,
  discardClearedDraft,
  onRestoreClearedDraftRequest,
  saveClearedDraft,
  takeClearedDraft,
} from "./clearedDraftSlot.js";
import {
  addPromptStash,
  isStashAttachmentExpired,
  listPromptStashes,
  removePromptStash,
  type PromptStashEntry,
  type StashedPromptContexts,
} from "./promptStashStore.js";
import type { useComposerAttachments } from "./useComposerAttachments.js";

type AttachmentsApi = Pick<
  ReturnType<typeof useComposerAttachments>,
  "detachReadyAttachments" | "reattachAttachments" | "addSessionOwnedAttachment" | "addAttachmentLocalPaths" | "openAttachmentPicker" | "attachments"
>;

export interface ComposerStashState {
  menuOpen: boolean;
  entries: readonly PromptStashEntry[];
  close: () => void;
  restore: (id: string) => void;
  discard: (id: string) => void;
  attachAgain: () => void;
}
type AttachmentItem = ReturnType<AttachmentsApi["detachReadyAttachments"]>[number];

/** Prompts sent from this window in this run, newest last (searchable with history saving off). */
const sentThisRun: string[] = [];
/** The same prompts with where and when they were sent, for the scoped search (row 2062). */
const sentThisRunHits: PromptHistoryHit[] = [];
let lastFocusedSlot: string | null = null;

export function recordPromptSentThisRun(text: string, origin?: { workspacePath: string; taskId?: string | null }): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (origin) {
    sentThisRunHits.push({
      text: trimmed,
      workspacePath: origin.workspacePath,
      ...(origin.taskId ? { taskId: origin.taskId } : {}),
      sentAt: Date.now(),
      source: "run",
    });
    if (sentThisRunHits.length > 200) sentThisRunHits.shift();
  }
  const existing = sentThisRun.indexOf(trimmed);
  if (existing >= 0) sentThisRun.splice(existing, 1);
  sentThisRun.push(trimmed);
  if (sentThisRun.length > 200) sentThisRun.shift();
}

/** This run's prompts first (newest first), then saved history; equal texts once (row 1671). */
export function mergePromptHistorySearch(query: string, saved: readonly string[]): string[] {
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const result: string[] = [];
  for (const text of [...[...sentThisRun].reverse(), ...saved]) {
    if (seen.has(text) || (needle && !text.toLowerCase().includes(needle))) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

export function useComposerV508(input: {
  workspacePath: string;
  workspaceKey: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  scopeId: string | null;
  inputApiRef: MutableRefObject<LexicalChatInputHandle | null>;
  attachmentsApi: AttachmentsApi;
  bindings: ComposerV508Extensions["bindings"];
  historySaved: boolean;
  ghostSuggestion?: ComposerV508Extensions["ghostSuggestion"];
  onStatus?: (message: string) => void;
  /**
   * Row 3139: prompt-context chips beside the editor state. `takeContexts` reads and clears the
   * live chips for a stash; `restoreContexts` puts a stash's chips back. Each context hook stays
   * the owner; this is only the hand-off at stash time.
   */
  promptContextsApi?: {
    takeContexts: () => StashedPromptContexts;
    restoreContexts: (contexts: StashedPromptContexts) => void;
  };
}): { extensions: ComposerV508Extensions; markSent: (text: string) => void; markFocused: () => void; stash: ComposerStashState } {
  const slotKey = clearedDraftSlotKey(input.workspaceKey, input.scopeId);
  const ref = useRef(input);
  ref.current = input;
  const restore = useCallback((): boolean => {
    const draft = takeClearedDraft<AttachmentItem>(slotKey);
    if (!draft) return false;
    const api = ref.current.inputApiRef.current;
    if (!api) return false;
    if (draft.editorStateJson) api.setEditorStateJson(draft.editorStateJson);
    else api.setText(draft.text);
    if (draft.attachments.length > 0) ref.current.attachmentsApi.reattachAttachments(draft.attachments);
    api.focus();
    return true;
  }, [slotKey]);
  useEffect(
    () =>
      onRestoreClearedDraftRequest((detail) => {
        if (detail.handled || lastFocusedSlot !== slotKey) return;
        detail.handled = true;
        if ((ref.current.inputApiRef.current?.getText() ?? "").length > 0) {
          detail.refusal = "Clear the composer before restoring the cleared draft.";
          return;
        }
        if (!restore()) detail.refusal = "There is no cleared draft to restore.";
      }),
    [restore, slotKey],
  );
  // Row 1680: a quote of this task's transcript is appended to the draft; nothing is sent.
  useEffect(
    () =>
      onComposerQuote((request) => {
        if (request.accepted || request.workspaceKey !== ref.current.workspaceKey || request.targetSessionId !== ref.current.scopeId) return;
        const api = ref.current.inputApiRef.current;
        const editor = api?.getLexicalEditor?.();
        if (!api || !editor) return;
        request.accepted = true;
        if (request.cite) {
          api.insertMention(buildCiteMention({ workspacePath: request.cite.workspacePath, sessionId: request.targetSessionId, rowId: request.cite.sourceRowId, text: request.cite.text }));
          insertAtSelection(editor, " ");
          api.focus();
          return;
        }
        for (const attachment of request.attachments ?? []) ref.current.attachmentsApi.addSessionOwnedAttachment(attachment);
        const existing = api.getText();
        if (request.placement === "prepend" && existing.trim()) {
          api.setText(`${request.markdown}${existing.endsWith("\n") ? "\n" : "\n\n"}${existing}`);
        } else {
          insertAtSelection(editor, `${existing.trim() ? (existing.endsWith("\n") ? "\n" : "\n\n") : ""}${request.markdown}`, true);
        }
        api.focus();
      }),
    [],
  );
  useEffect(() => {
    deliverComposerAppendAfterNavigation(input.scopeId, input.workspaceKey);
  }, [input.scopeId, input.workspaceKey]);
  const onClearDraft = useCallback<NonNullable<ComposerV508Extensions["onClearDraft"]>>(
    (draft) => {
      const attachments = draft.withAttachments ? ref.current.attachmentsApi.detachReadyAttachments() : [];
      saveClearedDraft(slotKey, { text: draft.text, editorStateJson: draft.editorStateJson, attachments });
    },
    [slotKey],
  );
  // Row 3137: the prompt stash.
  const [stashMenuOpen, setStashMenuOpen] = useState(false);
  const [stashEntries, setStashEntries] = useState<readonly PromptStashEntry[]>(() => listPromptStashes());
  const refreshStashes = useCallback(() => setStashEntries(listPromptStashes()), []);
  const restoreStash = useCallback(
    (id: string) => {
      const entry = listPromptStashes().find((candidate) => candidate.id === id);
      const api = ref.current.inputApiRef.current;
      if (!entry || !api) return;
      if (entry.editorStateJson) api.setEditorStateJson(entry.editorStateJson);
      else api.setText(entry.text);
      if (entry.contexts) ref.current.promptContextsApi?.restoreContexts(entry.contexts);
      const live = entry.attachments.filter((item) => !isStashAttachmentExpired(item));
      if (live.length > 0) ref.current.attachmentsApi.addAttachmentLocalPaths(live.map((item) => item.localPath));
      const expired = entry.attachments.length - live.length;
      removePromptStash(id);
      refreshStashes();
      setStashMenuOpen(false);
      api.focus();
      if (expired > 0 || entry.droppedAttachmentCount > 0) {
        toast(`${expired + entry.droppedAttachmentCount} stashed attachment${expired + entry.droppedAttachmentCount === 1 ? "" : "s"} could not come back. Attach ${expired + entry.droppedAttachmentCount === 1 ? "it" : "them"} again.`, {
          variant: "warning",
          position: "bottom-center",
        });
      }
    },
    [refreshStashes],
  );
  const taskServiceForChips = useOptionalServices()?.orvletTaskService;
  const onPasteTaskLink = useCallback(
    (link: string): boolean => {
      const api = ref.current.inputApiRef.current;
      const target = parseTaskLinkText(link);
      if (!api || !target) return false;
      const current = ref.current;
      const workspacePath = target.workspace ?? current.workspacePath;
      const meta = useTaskQueryCacheStore.getState().taskMetaByEntityKey[buildTaskEntityKey({ taskId: target.taskId, workspacePath })];
      // Row 3139: the chip appears at once, dashed while its title is unknown; a cached title settles
      // it immediately, otherwise the task-snapshot fetch settles it for this draft. A title that
      // cannot be fetched leaves the chip dashed with "Task" (the pull-request chip's degradation).
      if (meta?.title) {
        api.insertMention(buildTaskLinkMention(link, meta.title));
        api.focus();
        return true;
      }
      const id = taskLinkChipId(link);
      api.insertMention({ ...buildTaskLinkMention(link, "Task"), pending: true });
      api.focus();
      const fetchTitle = taskServiceForChips
        ? Promise.race([
            taskServiceForChips
              .getTaskSnapshot({
                taskId: target.taskId,
                workspacePath,
                ...(target.workspace || !current.workspaceIdentity ? {} : { workspaceIdentity: current.workspaceIdentity }),
                messageLimit: 1,
              })
              .then((snapshot) => snapshot?.meta?.title ?? null),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
          ]).catch(() => null)
        : Promise.resolve(null);
      void fetchTitle.then((title) => {
        if (!title) return;
        const settled = buildTaskLinkMention(link, title);
        ref.current.inputApiRef.current?.settleMention(id, { label: settled.label, markdown: settled.markdown, settled: true });
      });
      return true;
    },
    [taskServiceForChips],
  );
  const gitServiceForChips = useOptionalServices()?.gitService;
  const onPastePullRequestLink = useCallback(
    (url: string): boolean => {
      const api = ref.current.inputApiRef.current;
      const number = Number(/\/pull\/(\d+)/u.exec(url)?.[1] ?? "0");
      if (!api || number <= 0) return false;
      const id = `pull-request:${number}`;
      const chipMarkdown = (label: string) => {
        const safe = label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
        return `[${safe}](${url})`;
      };
      // Row 3139: the chip appears at once with a dashed outline; the title fetch settles it for this
      // draft, and a title that cannot be fetched leaves the chip dashed with the bare number.
      api.insertMention({ id, category: "context", label: `#${number}`, value: String(number), markdown: chipMarkdown(`#${number}`), pending: true });
      api.focus();
      const current = ref.current;
      const fetchTitle = gitServiceForChips
        ? Promise.race([
            gitServiceForChips
              .getPullRequestByNumber({ workspacePath: current.workspacePath, ...(current.workspaceIdentity ? { workspaceIdentity: current.workspaceIdentity } : {}), number })
              .then((result) => (result.ok ? result.value.title : null)),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
          ]).catch(() => null)
        : Promise.resolve(null);
      void fetchTitle.then((title) => {
        const label = title ? `#${number} ${title}`.slice(0, 120) : `#${number}`;
        ref.current.inputApiRef.current?.settleMention(id, {
          label,
          markdown: chipMarkdown(label),
          ...(title ? { settled: true } : {}),
        });
      });
      return true;
    },
    [gitServiceForChips],
  );
  const onStashShortcut = useCallback(() => {
    const api = ref.current.inputApiRef.current;
    if (!api) return;
    const text = api.getText();
    if (text.trim().length > 0 || ref.current.attachmentsApi.attachments.length > 0) {
      const editorStateJson = JSON.stringify(api.getLexicalEditor?.().getEditorState().toJSON() ?? null);
      const items = ref.current.attachmentsApi.detachReadyAttachments();
      const contexts = ref.current.promptContextsApi?.takeContexts();
      const entry = addPromptStash({
        text,
        ...(editorStateJson && editorStateJson !== "null" ? { editorStateJson } : {}),
        attachments: items,
        ...(contexts ? { contexts } : {}),
      });
      api.setText("");
      refreshStashes();
      if (entry) toast("Draft stashed. Press the stash key in an empty composer to bring it back.", { variant: "info", position: "bottom-center" });
      return;
    }
    const entries = listPromptStashes();
    setStashEntries(entries);
    if (entries.length === 0) {
      toast("There are no stashed drafts.", { variant: "info", position: "bottom-center" });
    } else if (entries.length === 1 && entries[0]!.attachments.every((item) => !isStashAttachmentExpired(item))) {
      restoreStash(entries[0]!.id);
    } else {
      setStashMenuOpen(true);
    }
  }, [refreshStashes, restoreStash]);
  const stash = useMemo<ComposerStashState>(
    () => ({
      menuOpen: stashMenuOpen,
      entries: stashEntries,
      close: () => setStashMenuOpen(false),
      restore: restoreStash,
      discard: (id) => {
        removePromptStash(id);
        const next = listPromptStashes();
        setStashEntries(next);
        if (next.length === 0) setStashMenuOpen(false);
      },
      attachAgain: () => {
        setStashMenuOpen(false);
        ref.current.attachmentsApi.openAttachmentPicker();
      },
    }),
    [restoreStash, stashEntries, stashMenuOpen],
  );
  const searchPromptHistory = useCallback(
    (query: string) =>
      mergePromptHistorySearch(query, ref.current.historySaved ? searchSavedPromptHistory(ref.current.workspacePath, query) : []),
    [],
  );
  const onSaveAsTemplate = useCallback((text: string) => {
    const current = ref.current;
    useSaveAsTemplateStore.getState().open({
      text,
      workspacePath: current.workspacePath,
      ...(current.workspaceIdentity ? { workspaceIdentity: current.workspaceIdentity } : {}),
      ...(current.remoteSessionId ? { remoteSessionId: current.remoteSessionId } : {}),
    });
  }, []);
  const searchPromptHistoryHits = useCallback((query: string, scope: PromptHistoryScope): readonly RankedPromptHistoryHit[] => {
    const current = ref.current;
    const hits = [
      ...[...sentThisRunHits].reverse(),
      ...(current.historySaved ? listSavedPromptHistoryHits(current.workspacePath) : []),
    ];
    return rankPromptHistory(hits, query, scope, {
      workspacePath: current.workspacePath,
      taskId: current.scopeId,
      projectWorkspacePaths: resolveProjectWorkspacePaths(current.workspacePath, useWorktreeProjectStore.getState().infoByPath),
    });
  }, []);
  const describePromptHistoryHit = useCallback((hit: RankedPromptHistoryHit) => {
    const task = hit.taskId
      ? useTaskQueryCacheStore.getState().taskMetaByEntityKey[buildTaskEntityKey({ taskId: hit.taskId, workspacePath: hit.workspacePath })]
      : undefined;
    const segments = hit.workspacePath.replace(/[\\/]+$/u, "").split(/[\\/]/u);
    return { ...(task?.title ? { chat: task.title } : {}), workspace: segments.at(-1) || hit.workspacePath || "Unknown" };
  }, []);
  const openPromptHistoryChat = useCallback((hit: RankedPromptHistoryHit): boolean => {
    if (!hit.taskId || !hit.workspacePath) return false;
    // The chat opens at the matching message: its text is the query of the conversation find.
    requestOpenTaskForApproval({ taskId: hit.taskId, workspacePath: hit.workspacePath });
    // The highlight is sent once the chat has opened, so its opening scroll does not undo the jump.
    const highlight = { taskId: hit.taskId, workspacePath: hit.workspacePath, query: hit.text.slice(0, 200), snippet: hit.text.slice(0, 200) };
    window.setTimeout(() => requestChatHighlight(highlight), 600);
    return true;
  }, []);
  const extensions = useMemo<ComposerV508Extensions>(
    () => ({
      bindings: input.bindings,
      onClearDraft,
      restoreClearedDraft: restore,
      onStashShortcut,
      onPasteTaskLink,
      onPastePullRequestLink,
      searchPromptHistory,
      searchPromptHistoryHits,
      describePromptHistoryHit,
      openPromptHistoryChat,
      onSaveAsTemplate,
      ghostSuggestion: input.ghostSuggestion ?? null,
    }),
    [
      input.bindings,
      input.ghostSuggestion,
      describePromptHistoryHit,
      onClearDraft,
      onSaveAsTemplate,
      onStashShortcut,
      onPasteTaskLink,
      onPastePullRequestLink,
      openPromptHistoryChat,
      restore,
      searchPromptHistory,
      searchPromptHistoryHits,
    ],
  );
  const markSent = useCallback(
    (text: string) => {
      discardClearedDraft(slotKey);
      // A new chat's first prompt is sent from the draft scope: it has no chat id yet.
      const scope = ref.current.scopeId;
      recordPromptSentThisRun(text, { workspacePath: ref.current.workspacePath, taskId: scope === V4_DRAFT_SCOPE_ROOT ? null : scope });
    },
    [slotKey],
  );
  const markFocused = useCallback(() => {
    lastFocusedSlot = slotKey;
  }, [slotKey]);
  return { extensions, markSent, markFocused, stash };
}
