// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3136: the dialog behind "Edit from here". It loads the checkpoint tree when it opens, offers only
// the modes valid for this task (no mode when the provider cannot rewind; files only for an isolated
// worktree task), restores the checkpoint before the message through the pane's CAS command path, and
// puts the message and its attachments in the message box above any unsent draft.
import { useEffect, useState, type ReactNode } from "react";
import type { CheckpointRestoreMode, CommandAck, V4ConversationCheckpointsResult } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";
import { checkpointBeforeMessage, editFromHereComposerInsert, editFromHereModes, onEditFromHere, type EditFromHereRequest } from "@/v4/editFromHere.js";

type LoadState =
  | { kind: "loading" }
  | { kind: "unavailable"; message: string }
  | { kind: "ready"; tree: V4ConversationCheckpointsResult; checkpointId: string };

export function useEditFromHere(input: {
  sessionId: string | null;
  workspaceKey: string;
  /** Host-confirmed managed worktree; only then is "Revert files too" offered (row 3136). */
  isolatedWorktree: boolean;
  restore: (request: { checkpointId: string; mode: CheckpointRestoreMode }) => Promise<CommandAck>;
}): ReactNode {
  const { sessionId, workspaceKey, isolatedWorktree, restore } = input;
  const { checkpoints } = useV4Conversation();
  const [request, setRequest] = useState<EditFromHereRequest | null>(null);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  useEffect(
    () =>
      onEditFromHere((next) => {
        if (next.sessionId === sessionId) setRequest(next);
      }),
    [sessionId],
  );
  useEffect(() => {
    if (!request || !sessionId) return;
    let cancelled = false;
    setLoad({ kind: "loading" });
    if (!checkpoints) {
      setLoad({ kind: "unavailable", message: "This provider cannot go back to an earlier message." });
      return;
    }
    void (async () => {
      try {
        const tree = await checkpoints({ sessionId });
        if (cancelled) return;
        if (tree.canRewindConversation === false) {
          setLoad({ kind: "unavailable", message: "This provider cannot go back to an earlier message." });
          return;
        }
        if (tree.running) {
          setLoad({ kind: "unavailable", message: "Wait for the running turn to finish, or stop it, before editing from here." });
          return;
        }
        const checkpointId = checkpointBeforeMessage(tree.items, request.text);
        if (!checkpointId) {
          setLoad({ kind: "unavailable", message: "This message has no checkpoint to go back to." });
          return;
        }
        setLoad({ kind: "ready", tree, checkpointId });
      } catch {
        if (!cancelled) setLoad({ kind: "unavailable", message: "This provider cannot go back to an earlier message." });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [checkpoints, request, sessionId]);
  const modes =
    load.kind === "ready"
      ? editFromHereModes({
          ...(load.tree.canRewindConversation !== undefined ? { canRewindConversation: load.tree.canRewindConversation } : {}),
          isolatedWorktree,
        })
      : [];
  const run = async (mode: CheckpointRestoreMode) => {
    if (!request || !sessionId || load.kind !== "ready") return;
    setBusy(true);
    try {
      const ack = await restore({ checkpointId: load.checkpointId, mode });
      const result = ack.result?.type === "restoreCheckpoint" ? ack.result : null;
      if (ack.status !== "accepted" || result?.disposition !== "restored") {
        toast(result?.response ?? ack.message ?? "The task could not go back to before this message.", { variant: "warning" });
        return;
      }
      dispatchComposerAppend({
        targetSessionId: sessionId,
        workspaceKey,
        ...editFromHereComposerInsert(request),
      });
      toast("Went back to before that message. Its text is in the message box.");
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setBusy(false);
      setRequest(null);
    }
  };
  return (
    <Dialog open={request !== null} onOpenChange={(open) => (!open && !busy ? setRequest(null) : undefined)}>
      <DialogContent data-testid="edit-from-here-dialog">
        <DialogHeader>
          <DialogTitle>Edit from here</DialogTitle>
          <DialogDescription>The task goes back to just before this message, and the message returns to the message box. Nothing is sent.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          {load.kind === "loading" ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="edit-from-here-loading">
              Checking what this task can go back to…
            </p>
          ) : load.kind === "unavailable" ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="edit-from-here-unavailable">
              {load.message}
            </p>
          ) : (
            modes.map((option) => (
              <Button key={option.mode} type="button" variant="outline" disabled={busy} data-testid={`edit-from-here-${option.mode}`} className="h-auto flex-col items-start gap-0.5 py-2 text-left" onClick={() => void run(option.mode)}>
                <span>{option.label}</span>
                <span className="text-ui-sm font-normal text-foreground-subtle">{option.description}</span>
              </Button>
            ))
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setRequest(null)}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
