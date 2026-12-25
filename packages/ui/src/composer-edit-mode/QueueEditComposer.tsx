import { useEffect, useRef, useState, type RefObject } from "react";
import type { CommandAck, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { ChatPromptEditor } from "@/prompt-editor/ChatPromptEditor.js";
import { ComposerEditBar } from "./ComposerEditBar.js";
import { updateIsolatedEditDraft } from "./store.js";
import type { ComposerEditModeHandle } from "./useComposerEditMode.js";

/** This editor never replaces or submits the normal composer. Only the queue text is changed. */
export function QueueEditComposer({
  mode,
  snapshotRef,
  sessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  dispatchCommand,
}: {
  mode: ComposerEditModeHandle;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  dispatchCommand: (
    type: "editQueueItem",
    payload: Record<string, unknown>,
    sessionId: string,
    baseRevision: number,
  ) => Promise<CommandAck>;
}) {
  const editor = useRef<LexicalChatInputHandle | null>(null);
  const saving = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const edit = mode.editSession;
  useEffect(() => {
    editor.current?.focus();
  }, [edit?.scopeId, edit?.focusRequest]);
  if (edit?.target.kind !== "queueItem") return null;
  const { queueItemId } = edit.target;
  const { leaseId, leaseProof, scopeId, loadedText } = edit;
  const canSave = edit.lockConfirmed && !mode.invalidReason && !submitting;
  async function submit(newText: string) {
    const current = snapshotRef.current;
    const item = current?.queue.items.find((entry) => entry.queueItemId === queueItemId);
    if (
      saving.current ||
      !canSave ||
      !newText.trim() ||
      !leaseId ||
      !leaseProof ||
      current?.sessionId !== sessionId ||
      !item ||
      item.text !== loadedText ||
      item.editLock?.editorId !== mode.editorId ||
      item.editLock.leaseId !== leaseId
    )
      return;
    saving.current = true;
    setSubmitting(true);
    setFailed(false);
    try {
      const ack = await dispatchCommand(
        "editQueueItem",
        {
          queueItemId,
          newText,
          editLock: { editorId: mode.editorId, leaseId, leaseProof },
        },
        sessionId,
        current.revision,
      );
      if (ack.status === "accepted" || ack.status === "duplicate") mode.finishEdit();
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  }
  return (
    <ChatPromptEditor
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      taskId={sessionId}
      inputApiRef={editor}
      initialValue={loadedText}
      submitting={submitting}
      disabled={submitting}
      submitDisabled={!canSave}
      submitLabel="Save queued message"
      inputTestId="queue-edit-input"
      submitTestId="queue-edit-save"
      enableMentionPanel={false}
      topContent={
        <div className="w-full">
          <ComposerEditBar
            target={edit.target}
            invalidReason={mode.invalidReason}
            submitting={submitting}
            onCancel={() => {
              if (!saving.current) mode.cancelEdit();
            }}
          />
          {failed ? (
            <p role="alert" className="text-ui-sm">
              Save was not confirmed. Check the queue before retrying or copy your changes.
            </p>
          ) : null}
        </div>
      }
      onChange={(text) => updateIsolatedEditDraft(scopeId, { text })}
      onSubmit={(text) => {
        void submit(text);
        // Lexical must retain the draft until the owner acknowledges the command.
        return false;
      }}
    />
  );
}
