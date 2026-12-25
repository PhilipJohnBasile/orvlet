// FileEditor side of the per-change review of agent edits (specs/editor-agent-hunk-review.md; ledger
// row 1686): turns the review store's entry for this file into inline hunks, and performs Reject,
// Undo and the external-change choices through the editor's file service (the version that was read
// is required for every write, so a concurrent change conflicts and nothing is written).
import { useCallback, useEffect, useMemo } from "react";
import type { WorkspaceTextFileVersion, WriteWorkspaceTextFileResult } from "@orvlet/shared";
import { applyLineEnding, isDraftDirty, type FileEditorDraft, type LineEnding } from "@/lib/fileEditor.js";
import { computeAgentHunks, rejectAgentHunk, useAgentHunkReviewStore, type AgentHunk } from "./agentHunkReview.js";
import type { AgentHunkDisplay } from "./codemirror/agentHunks.js";

/** A disk version that differs from the agent's text is external only if it stays so this long (the agent call may still be on its way). */
export const AGENT_HUNK_EXTERNAL_GRACE_MS = 1_500;

export interface AgentHunkReviewFileService {
  writeWorkspaceTextFile(params: { workspaceRoot: string; path: string; content: string; expectedSha256: string }): Promise<WriteWorkspaceTextFileResult>;
}

export interface AgentHunkReviewController {
  display: AgentHunkDisplay | null;
  hunks: AgentHunk[];
  active: boolean;
  external: boolean;
  canUndo: boolean;
  dirty: boolean;
  busy: boolean;
  undo(): Promise<void>;
  reloadFromDisk(): void;
  keepAgentVersion(): Promise<void>;
  done(): void;
}

export function useAgentHunkReview(input: {
  draftKey: string;
  draft: FileEditorDraft | undefined;
  workspaceRoot: string;
  path: string;
  fileService: AgentHunkReviewFileService;
  /** Reloads the file from disk into the editor (FileEditor's read with replace). */
  reload: () => Promise<unknown>;
  onStatus: (text: string, tone: "info" | "error") => void;
}): AgentHunkReviewController {
  const { draftKey, draft, workspaceRoot, path, fileService, reload, onStatus } = input;
  const entry = useAgentHunkReviewStore((state) => state.entries[draftKey]);
  const dirty = isDraftDirty(draft);
  const diskText = draft?.baseText;

  // A new agent text: show it in a clean editor.
  useEffect(() => {
    if (!entry || entry.external || dirty || diskText === undefined || diskText === entry.agentText) return;
    void reload();
    // Only the agent's text decides; a reload's own result is checked by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry?.agentText]);

  // A disk version nobody in this review wrote: after a short grace, the controls are stale.
  useEffect(() => {
    if (!entry || entry.external || diskText === undefined || diskText === entry.agentText) return;
    const timer = setTimeout(() => {
      const current = useAgentHunkReviewStore.getState().entries[draftKey];
      if (current && !current.busy && current.agentText !== diskText) useAgentHunkReviewStore.getState().markExternal(draftKey, diskText);
    }, AGENT_HUNK_EXTERNAL_GRACE_MS);
    return () => clearTimeout(timer);
  }, [diskText, draftKey, entry]);

  const hunks = useMemo(() => (entry && !entry.external ? computeAgentHunks(entry.base, entry.agentText) : []), [entry]);
  const showing = Boolean(entry && !entry.external && diskText === entry.agentText);

  const write = useCallback(
    async (text: string, version: WorkspaceTextFileVersion, lineEnding: LineEnding): Promise<boolean> => {
      const result = await fileService.writeWorkspaceTextFile({ workspaceRoot, path, content: applyLineEnding(text, lineEnding), expectedSha256: version.sha256 });
      if (result.status === "saved") return true;
      onStatus(result.status === "conflict" ? "The file changed on disk; nothing was written." : result.message, "error");
      return false;
    },
    [fileService, onStatus, path, workspaceRoot],
  );

  const reject = useCallback(
    async (hunkId: string) => {
      const store = useAgentHunkReviewStore.getState();
      const current = store.entries[draftKey];
      if (!current || current.busy || current.external || !draft || isDraftDirty(draft) || draft.baseText !== current.agentText) return;
      const hunk = computeAgentHunks(current.base, current.agentText).find((candidate) => candidate.id === hunkId);
      if (!hunk) return;
      const next = rejectAgentHunk(current.base, current.agentText, hunk);
      store.setBusy(draftKey, true);
      try {
        if (!(await write(next, draft.version, draft.lineEnding))) {
          store.setBusy(draftKey, false);
          return;
        }
        // The text is ours: record it before the reload sees it, so it is never taken for an outside change.
        useAgentHunkReviewStore.getState().rejected(draftKey, hunkId, current.agentText, next);
        await reload();
        onStatus("Rejected the change; the rest of the agent's edits are kept.", "info");
      } catch (error) {
        useAgentHunkReviewStore.getState().setBusy(draftKey, false);
        onStatus(`Could not reject the change: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
    [draft, draftKey, onStatus, reload, write],
  );

  const accept = useCallback(
    (hunkId: string) => {
      if (useAgentHunkReviewStore.getState().accept(draftKey, hunkId)) onStatus("Accepted the change.", "info");
    },
    [draftKey, onStatus],
  );

  const undo = useCallback(async () => {
    const store = useAgentHunkReviewStore.getState();
    const current = store.entries[draftKey];
    if (!current || current.busy || current.external || !draft || isDraftDirty(draft)) return;
    const decision = store.popDecision(draftKey);
    if (!decision) return;
    if (decision.kind === "accept") {
      onStatus("Undid the accept; the change is pending again.", "info");
      return;
    }
    store.setBusy(draftKey, true);
    try {
      if (draft.baseText !== decision.nextText || !(await write(decision.previousText, draft.version, draft.lineEnding))) {
        useAgentHunkReviewStore.getState().pushDecision(draftKey, decision);
        if (draft.baseText !== decision.nextText) onStatus("The file changed since the reject; it cannot be undone.", "error");
        return;
      }
      useAgentHunkReviewStore.getState().setAgentText(draftKey, decision.previousText);
      await reload();
      onStatus("Undid the reject; the agent's change is back.", "info");
    } catch (error) {
      useAgentHunkReviewStore.getState().pushDecision(draftKey, decision);
      onStatus(`Could not undo: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }, [draft, draftKey, onStatus, reload, write]);

  const reloadFromDisk = useCallback(() => {
    const current = useAgentHunkReviewStore.getState().entries[draftKey];
    if (!current?.external) return;
    useAgentHunkReviewStore.getState().adoptDiskText(draftKey, current.external.text);
    void reload();
  }, [draftKey, reload]);

  const keepAgentVersion = useCallback(async () => {
    const store = useAgentHunkReviewStore.getState();
    const current = store.entries[draftKey];
    if (!current?.external || !draft || isDraftDirty(draft)) return;
    store.setBusy(draftKey, true);
    try {
      if (!(await write(current.agentText, draft.version, draft.lineEnding))) {
        store.setBusy(draftKey, false);
        return;
      }
      useAgentHunkReviewStore.setState((state) => ({ entries: { ...state.entries, [draftKey]: { ...current, external: null, busy: false } } }));
      await reload();
      onStatus("Kept the agent's version.", "info");
    } catch (error) {
      useAgentHunkReviewStore.getState().setBusy(draftKey, false);
      onStatus(`Could not keep the agent's version: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }, [draft, draftKey, onStatus, reload, write]);

  const done = useCallback(() => useAgentHunkReviewStore.getState().clear(draftKey), [draftKey]);

  const display = useMemo<AgentHunkDisplay | null>(
    () =>
      showing && hunks.length > 0
        ? { hunks, actionable: !dirty && !entry?.busy, onAccept: accept, onReject: (hunkId) => void reject(hunkId) }
        : null,
    [accept, dirty, entry?.busy, hunks, reject, showing],
  );

  return {
    display,
    hunks,
    active: Boolean(entry),
    external: Boolean(entry?.external),
    canUndo: Boolean(entry && entry.history.length > 0 && !entry.external),
    dirty,
    busy: Boolean(entry?.busy),
    undo,
    reloadFromDisk,
    keepAgentVersion,
    done,
  };
}
