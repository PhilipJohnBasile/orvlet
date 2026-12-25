// Collab-command input projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only assembles the
// collab command input; no pane state is written.
import { useMemo } from "react";
import type { CollabCommandInput } from "@/collab/CollabSessionBar.js";

export interface SessionPaneCollabInputInput {
  sessionId: string | null;
  snapshot: { meta: { title?: string } } | null | undefined;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  temporarySession: boolean;
  cliSlashCommandNames: ReadonlySet<string>;
}

export function useSessionPaneCollabInput({
  sessionId,
  snapshot,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  temporarySession,
  cliSlashCommandNames,
}: SessionPaneCollabInputInput) {
  const collabInput = useMemo<CollabCommandInput>(
    () => ({
      sessionId,
      title: snapshot?.meta.title ?? "",
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      remoteSessionId: remoteSessionId ?? null,
      temporary: temporarySession,
      cliSlashCommandNames,
    }),
    [
      cliSlashCommandNames,
      remoteSessionId,
      sessionId,
      snapshot?.meta.title,
      temporarySession,
      workspaceIdentity,
      workspacePath,
    ],
  );
  return { collabInput };
}
