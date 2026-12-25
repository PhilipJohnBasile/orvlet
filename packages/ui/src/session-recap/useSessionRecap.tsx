// Automatic and on-demand session recaps (specs/session-recap.md). The last-seen time is owned by
// sessionLastSeen.ts; this hook only reads and refreshes it while the task is on screen.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import type { LocalComposerCommandResult } from "@/v4/useCoreSlashCommands.js";
import { SessionRecapCard, type SessionRecapView } from "./SessionRecapCard.js";
import { buildSessionRecap, recapHasAgentActivity } from "./sessionRecap.js";
import { browserLastSeenStorage, readTaskLastSeen, writeTaskLastSeen } from "./sessionLastSeen.js";

const REFRESH_MS = 15_000;

function windowIsLooking(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState !== "hidden" && document.hasFocus();
}

export interface SessionRecapInput {
  workspaceKey: string;
  /** Null for drafts and temporary chats: no recap. */
  taskId: string | null;
  /** This pane is the focused one. */
  active: boolean;
  snapshot: ConversationSnapshot | null | undefined;
  cliSlashCommandNames: ReadonlySet<string>;
}

export interface SessionRecapResult {
  card: ReactNode;
  appCommands: AppSlashCommand[];
  handleCommandText: (text: string) => LocalComposerCommandResult;
}

export function useSessionRecap(input: SessionRecapInput): SessionRecapResult {
  const { settings, update } = useSettings();
  return useSessionRecapState({
    ...input,
    automatic: settings?.sessionRecapAuto !== false,
    turnOffAutomatic: () => update({ sessionRecapAuto: false }),
  });
}

/** The recap behaviour with the setting passed in (the settings service stays in `useSessionRecap`). */
export function useSessionRecapState(
  input: SessionRecapInput & { automatic: boolean; turnOffAutomatic: () => Promise<void> },
): SessionRecapResult {
  const { workspaceKey, taskId, active, snapshot, cliSlashCommandNames, automatic, turnOffAutomatic } = input;
  const viewKey = taskId ? `${workspaceKey}\u0000${taskId}` : null;
  // The card belongs to one task; another task's card is never shown.
  const [view, setView] = useState<{ key: string; view: SessionRecapView; shownAt: number } | null>(null);
  const [looking, setLooking] = useState(windowIsLooking);
  /** The last-seen time before the current visit (what `/recap` and the automatic card cover). */
  const visitSinceRef = useRef<number | null>(null);
  /** Set at a visit's start until the snapshot can be checked once. */
  const pendingAutoRef = useRef<number | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    const sync = () => setLooking(windowIsLooking());
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  const onScreen = Boolean(taskId) && active && looking;

  // A visit: remember what was last seen, then keep the time fresh until the visit ends.
  useEffect(() => {
    if (!onScreen || !taskId) return;
    const storage = browserLastSeenStorage();
    const previous = readTaskLastSeen(storage, workspaceKey, taskId);
    visitSinceRef.current = previous;
    pendingAutoRef.current = previous;
    const touch = () => writeTaskLastSeen(storage, workspaceKey, taskId, Date.now());
    const timer = setInterval(touch, REFRESH_MS);
    return () => {
      clearInterval(timer);
      touch();
    };
  }, [onScreen, taskId, workspaceKey]);

  const rows = snapshot?.rows.window;
  useEffect(() => {
    const since = pendingAutoRef.current;
    if (since === null || !rows || !onScreen) return;
    pendingAutoRef.current = null;
    if (!automatic || !recapHasAgentActivity(rows, since)) return;
    const recap = buildSessionRecap(rows, since, snapshotRef.current);
    if (recap && viewKey) setView({ key: viewKey, view: { kind: "recap", recap }, shownAt: Date.now() });
  }, [automatic, onScreen, rows, viewKey]);

  // A message sent after the card closes it.
  useEffect(() => {
    if (view && rows?.some((row) => row.kind === "userInput" && row.createdAt > view.shownAt)) setView(null);
  }, [rows, view]);

  const showOnDemand = useCallback(() => {
    if (!viewKey) return;
    const since = visitSinceRef.current;
    const current = snapshotRef.current;
    const recap = since === null || !current ? null : buildSessionRecap(current.rows.window, since, current);
    setView({ key: viewKey, view: recap ? { kind: "recap", recap } : { kind: "nothing", since }, shownAt: Date.now() });
  }, [viewKey]);

  const available = Boolean(taskId) && !cliSlashCommandNames.has("recap");
  const handleCommandText = useCallback(
    (text: string): LocalComposerCommandResult => {
      if (!available || !/^\/recap\s*$/iu.test(text.trim())) return null;
      return { kind: "local", run: showOnDemand };
    },
    [available, showOnDemand],
  );
  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      available
        ? [
            {
              value: "recap",
              description: "Show what happened since you last looked at this task",
              keywords: ["recap", "summary", "catch up", "away", "what happened"],
              run: showOnDemand,
            },
          ]
        : [],
    [available, showOnDemand],
  );

  const card = view && view.key === viewKey ? (
    <SessionRecapCard
      view={view.view}
      automaticEnabled={automatic}
      onDismiss={() => setView(null)}
      onTurnOffAutomatic={() => {
        void turnOffAutomatic()
          .then(() => toast("Automatic recaps are off. /recap still shows one."))
          .catch((error: unknown) => toast(`Could not change the setting: ${error instanceof Error ? error.message : String(error)}`));
      }}
    />
  ) : null;
  return { card, appCommands, handleCommandText };
}
