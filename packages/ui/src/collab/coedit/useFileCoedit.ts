// Co-editing from the file editor (specs/collab-coediting.md, "Start" and "End"): whether this editor
// can offer Co-edit (this window shares a task of this editor's project), the start (checks, text,
// Main, checks and text again), the re-check on reload, and the binding the editor installs while
// it is the co-edited file.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IEditorCompletionService } from "@orvlet/services";
import { COLLAB_COEDIT_FILE_REFUSED, COLLAB_COEDIT_STOPPED } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useCollabStore } from "@/collab/collabStore.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useCollabCoeditStore } from "./collabCoeditStore.js";
import type { HostCoeditSession } from "./hostCoeditSession.js";
import { startCoedit } from "./startCoedit.js";

export interface FileCoedit {
  /** This window shares a task of this editor's project: the toolbar offers Co-edit. */
  available: boolean;
  /** This editor's file is the co-edited one. */
  active: boolean;
  /** The connected guests' names (joined for display) while any guest is in the session. */
  guestName: string | null;
  start(): Promise<void>;
  stop(): void;
  /** Runs the Host's file check again (after a reload from disk); ends co-editing when refused. */
  recheck(): Promise<void>;
  /** The last refusal, end reason or notice, for the status row. */
  message: string | null;
  /** The shared text while active, for the editor's binding. */
  session: HostCoeditSession | null;
}

let docCounter = 0;

export function useFileCoedit(input: {
  path: string;
  fileName: string;
  workspaceKey: string;
  isRemote: boolean;
  checkService: Pick<IEditorCompletionService, "checkEditFlowPaths"> | null;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The editor's text and the file's version on disk, now. */
  snapshot(): { text: string; version: string };
}): FileCoedit {
  const {
    path,
    fileName,
    workspaceKey,
    isRemote,
    checkService,
    workspacePath,
    workspaceIdentity,
    snapshot,
  } = input;
  const attempt = useRef<AbortController | null>(null);
  const platform = useOptionalPlatform();
  const collabSession = useCollabStore((state) => state.state?.session ?? null);
  const scope = useCollabStore((state) => state.scope);
  const active = useCollabCoeditStore((state) => state.active);
  const endedReason = useCollabCoeditStore((state) => state.endedReason);
  const notice = useCollabCoeditStore((state) => state.notice);
  const [message, setMessage] = useState<string | null>(null);
  const scopeKey = scope ? scope.workspaceIdentity?.trim() || scope.workspacePath : null;
  const available = Boolean(
    !isRemote &&
    platform?.openCollabDoc &&
    collabSession?.ownedHere &&
    scopeKey === workspaceKey &&
    checkService,
  );
  const isActive = active?.path === path && active.workspaceKey === workspaceKey;

  const check = useCallback(async (): Promise<string | null> => {
    if (!checkService) return "the project is not local.";
    try {
      const checked = await checkService.checkEditFlowPaths({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        paths: [path],
      });
      if (checked.accepted.some((entry) => entry.path === path)) return null;
      return checked.refused[0]?.reason ?? "it is not a file of this project.";
    } catch (error) {
      return getErrorMessage(error);
    }
  }, [checkService, path, workspaceIdentity, workspacePath]);

  const start = useCallback(async () => {
    if (
      !available ||
      !platform?.openCollabDoc ||
      !platform.closeCollabDoc ||
      !platform.sendCollabDocMessages ||
      !collabSession
    )
      return;
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    const generation = ++docCounter;
    setMessage(null);
    // One co-edited file per session: another one ends first.
    useCollabCoeditStore
      .getState()
      .active?.session.stop("The host started co-editing another file.");
    useCollabCoeditStore.getState().starting?.stop("The host started co-editing another file.");
    const store = useCollabCoeditStore.getState();
    const result = await startCoedit({
      path,
      name: path.split("/").filter(Boolean).pop() || fileName,
      sessionId: collabSession.sessionId,
      docId: `doc-${Date.now().toString(36)}-${generation}`,
      signal: controller.signal,
      isCurrent: () => generation === docCounter,
      bridge: {
        openCollabDoc: platform.openCollabDoc,
        closeCollabDoc: platform.closeCollabDoc,
        sendCollabDocMessages: platform.sendCollabDocMessages,
      },
      check,
      snapshot,
      guestName: (guestId) =>
        useCollabStore.getState().state?.session?.guests.find((guest) => guest.id === guestId)?.name ?? "Guest",
      onCreated: (session) => store.setStarting(session),
      onEnded: (session, reason) => useCollabCoeditStore.getState().ended(session, reason),
      options: {
        onNotice: (text) => useCollabCoeditStore.getState().setNotice(text),
        onGuestEdit: () => useCollabCoeditStore.getState().markGuestTouched(workspaceKey, path),
      },
    }).catch((error: unknown) => ({ message: getErrorMessage(error) }));
    if (controller.signal.aborted || attempt.current !== controller || generation !== docCounter) {
      if ("session" in result) result.session.stop("Co-editing start was cancelled.");
      return;
    }
    attempt.current = null;
    if ("message" in result) {
      useCollabCoeditStore.getState().setStarting(null);
      setMessage(result.message);
      return;
    }
    useCollabCoeditStore.getState().setActive({ path, workspaceKey, session: result.session });
  }, [available, check, collabSession, fileName, path, platform, snapshot, workspaceKey]);

  const stop = useCallback(() => {
    attempt.current?.abort();
    attempt.current = null;
    const current = useCollabCoeditStore.getState().active;
    if (current?.path === path && current.workspaceKey === workspaceKey)
      current.session.stop(COLLAB_COEDIT_STOPPED);
  }, [path, workspaceKey]);

  const recheck = useCallback(async () => {
    const current = useCollabCoeditStore.getState().active;
    if (current?.path !== path || current.workspaceKey !== workspaceKey) return;
    const refused = await check();
    if (refused && useCollabCoeditStore.getState().active?.session === current.session)
      current.session.stop(COLLAB_COEDIT_FILE_REFUSED);
  }, [check, path, workspaceKey]);

  // Closing the co-edited file's editor ends co-editing.
  useEffect(
    () => () => {
      attempt.current?.abort();
      attempt.current = null;
      const current = useCollabCoeditStore.getState().active;
      if (current?.path === path && current.workspaceKey === workspaceKey)
        current.session.stop("The host closed the file.");
    },
    [path, workspaceKey],
  );

  const guestNames = collabSession?.guests.length ? collabSession.guests.map((guest) => guest.name).join(", ") : null;
  return useMemo(
    () => ({
      available,
      active: isActive,
      guestName: guestNames,
      start,
      stop,
      recheck,
      message: isActive ? notice : (message ?? (endedReason && available ? endedReason : null)),
      session: isActive ? active!.session : null,
    }),
    [
      active,
      available,
      guestNames,
      endedReason,
      isActive,
      message,
      notice,
      recheck,
      start,
      stop,
    ],
  );
}
