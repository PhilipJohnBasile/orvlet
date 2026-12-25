// Council slash-command handlers for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handlers only parse a `/council` command
// and build its local run request; no pane state is written.
import { useCallback } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { CONVENE_COUNCIL_REMOTE_MESSAGE, isRemoteCouncilSession } from "@orvlet/shared/orvlet-protocol";
import { buildConversationSeed } from "@/lib/conversationBridge.js";
import { collectConversationExportEntries } from "@/lib/conversationExport.js";
import { requestNewCouncil } from "@/council/councilNavigation.js";
import { toast } from "@/components/ui/toast.js";
import { parseV4VisibleSlashCommand } from "@/v4/slashCommands.js";

export interface SessionPaneCouncilSlashCommandInput {
  councilSlashCommandAvailable: boolean;
  contextPinCount: number;
  remoteSessionId?: string | null;
  sessionId: string | null;
  workspaceIdentity?: string;
  workspaceKey: string;
  workspacePath: string;
  snapshotRef: { current: ConversationSnapshot | null };
}

export function useSessionPaneCouncilSlashCommand({
  councilSlashCommandAvailable,
  contextPinCount,
  remoteSessionId,
  sessionId,
  workspaceIdentity,
  workspaceKey,
  workspacePath,
  snapshotRef,
}: SessionPaneCouncilSlashCommandInput) {
  const readCouncilSlashCommand = useCallback((text: string, contextAttachmentCount: number) => {
    if (!councilSlashCommandAvailable || !/^\s*\/council(?:\s|$)/iu.test(text)) return null;
    const command = parseV4VisibleSlashCommand(text, [], {
      contextAttachmentCount: contextAttachmentCount + contextPinCount,
    });
    return command?.kind === "council" ? command : null;
  }, [contextPinCount, councilSlashCommandAvailable]);
  const handleCouncilSlashCommand = useCallback((text: string, contextAttachmentCount: number) => {
    const command = readCouncilSlashCommand(text, contextAttachmentCount);
    if (!command) return null;
    if (isRemoteCouncilSession(remoteSessionId, workspaceIdentity)) {
      toast(CONVENE_COUNCIL_REMOTE_MESSAGE, { variant: "warning" });
      return "blocked" as const;
    }
    const identity = workspaceIdentity?.trim();
    const currentSnapshot = snapshotRef.current;
    const entries = sessionId && !command.prompt && currentSnapshot
      ? collectConversationExportEntries(currentSnapshot.rows.window)
      : [];
    const prompt = entries.some(({ role }) => role === "user" || role === "assistant")
      ? buildConversationSeed(entries, "", { title: currentSnapshot?.meta?.title ?? "" }).text
      : command.prompt;
    return {
      kind: "local" as const,
      run: () => requestNewCouncil({
        preset: command.preset,
        ...(command.protocol ? { protocol: command.protocol } : {}),
        ...(command.rosterPresetId ? { rosterPresetId: command.rosterPresetId } : {}),
        prompt,
        origin: sessionId ? { sessionId, workspaceKey } : undefined,
        workspace: { workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) },
      }),
    };
  }, [readCouncilSlashCommand, remoteSessionId, sessionId, workspaceIdentity, workspaceKey, workspacePath]);
  return { readCouncilSlashCommand, handleCouncilSlashCommand };
}
