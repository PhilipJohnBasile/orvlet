// Per-action takeover (specs/takeover-audit.md): the browser pane's view of the Host's takeover
// session for its task. The panel calls the Local Host service through the ordinary service
// accessor; nothing here keeps control state of its own.
import { useEffect, useState } from "react";
import { takeoverTaskKey, type TakeoverPanelState } from "@orvlet/services";
import { useOptionalServices } from "@/hooks/useServices.js";

export interface TakeoverPanelController {
  state: TakeoverPanelState | null;
  takeControl(): void;
  handBack(): void;
  saveAudit(): void;
  replayAudit(): void;
  savedPath: string | null;
  replay: { ok: true; entries: string[] } | { ok: false; reason: string } | null;
}

export function useTakeoverPanel(input: {
  workspaceKey: string;
  workspacePath: string;
  sessionId: string | undefined;
}): TakeoverPanelController | null {
  const service = useOptionalServices()?.takeoverService;
  const sessionId = input.sessionId;
  const taskKey = sessionId ? takeoverTaskKey(input.workspaceKey, sessionId) : "";
  const [state, setState] = useState<TakeoverPanelState | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [replay, setReplay] = useState<TakeoverPanelController["replay"]>(null);

  useEffect(() => {
    if (!service || !sessionId) return;
    let live = true;
    void service
      .getState({ taskKey })
      .then((next) => {
        if (live) setState(next);
      })
      .catch(() => undefined);
    const subscription = service.onDidChange((event) => {
      if (!live || event.taskKey !== taskKey) return;
      void service
        .getState({ taskKey })
        .then((next) => {
          if (live) setState(next);
        })
        .catch(() => undefined);
    });
    return () => {
      live = false;
      subscription.dispose();
    };
  }, [service, sessionId, taskKey]);

  if (!service || !sessionId) return null;

  return {
    state,
    takeControl: () => {
      void service.takeControl({ taskKey }).then((next) => setState(next)).catch(() => undefined);
    },
    handBack: () => {
      void service.handBack({ taskKey }).then((next) => setState(next)).catch(() => undefined);
    },
    saveAudit: () => {
      void service
        .saveAudit({ taskKey, workspacePath: input.workspacePath, taskId: sessionId })
        .then((result) => setSavedPath(result.path))
        .catch(() => setSavedPath(null));
    },
    replayAudit: () => {
      void service
        .replayAudit({ workspacePath: input.workspacePath, taskId: sessionId })
        .then((result) => setReplay(result))
        .catch(() => setReplay({ ok: false, reason: "The saved audit could not be read." }));
    },
    savedPath,
    replay,
  };
}
