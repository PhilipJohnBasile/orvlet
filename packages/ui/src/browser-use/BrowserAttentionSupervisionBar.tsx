// The supervised-session controls of one agent browser tab (specs/browser-use.md, "Attention
// supervision (row 1531)"). The bar only displays the state Main pushes and forwards the user's
// deliberate choices (supervise, stop, Resume); it never decides anything itself. A tab or
// window focus change is not approval: only the Resume control releases a pause, and Main
// revalidates the live tab and destination before the Local Host owner does.
import { useEffect, useState } from "react";
import { EyeIcon, PauseCircleIcon } from "lucide-react";
import {
  describeBrowserAttentionPause,
  type BrowserAttentionSupervisionState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

const REFUSAL_TEXT: Record<string, string> = {
  "not-enrolled": "This session is no longer supervised.",
  "not-paused": "The session is not paused.",
  "wrong-pause": "The pause changed while you were resuming. Check the page, then resume again.",
  "window-unattended": "Supervision stays paused: this Orvlet window is not focused.",
  "tab-unattended": "Supervision stays paused: the session's tab is not the selected tab.",
  "tab-unavailable": "Supervision stays paused: the session's tab cannot be read right now.",
  "destination-changed": "Supervision stays paused: the page changed since this bar was shown. Check it, then resume.",
};

const UNAVAILABLE_TEXT: Record<string, string> = {
  "remote-session": "Supervised sessions are unavailable for remote sessions: Orvlet has no trusted attention signal for them.",
  "unsupported-backend": "Supervised sessions are unavailable for this browser backend.",
  "attention-signal-missing": "Supervised sessions are unavailable: no trusted attention signal.",
};

export function BrowserAttentionSupervisionBar({
  tabId,
  workspaceKey,
  workspaceIdentity,
  remoteSessionId,
  sessionId,
}: {
  tabId: string;
  workspaceKey?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId?: string;
}) {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<BrowserAttentionSupervisionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const supported = Boolean(
    platform?.enrollBrowserAttentionSupervision &&
      platform.resumeBrowserAttentionSupervision &&
      platform.queryBrowserAttentionSupervision &&
      platform.onBrowserAttentionSupervisionState,
  );
  const scope =
    workspaceKey && sessionId
      ? {
          workspaceKey,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
        }
      : null;
  const scopeKey = scope ? JSON.stringify(scope) : "";

  useEffect(() => {
    if (!supported || !scope || !platform?.queryBrowserAttentionSupervision) return;
    let cancelled = false;
    const matches = (payload: BrowserAttentionSupervisionState) =>
      payload.sessionId === scope.sessionId && (payload.remoteSessionId ?? "") === (scope.remoteSessionId ?? "");
    const unsubscribe = platform.onBrowserAttentionSupervisionState?.((payload) => {
      if (!cancelled && matches(payload)) setState(payload);
    });
    platform
      .queryBrowserAttentionSupervision(scope)
      .then((payload) => {
        if (!cancelled && matches(payload)) setState(payload);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
    // The scope is rebuilt per render; its serialized form is the dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, supported, scopeKey]);

  if (!supported || !scope) return null;

  const enroll = async (enrolled: boolean) => {
    if (busy || !platform?.enrollBrowserAttentionSupervision) return;
    setBusy(true);
    setFeedback(null);
    try {
      const next = await platform.enrollBrowserAttentionSupervision({ ...scope, enrolled });
      setState(next);
      if (enrolled && next.enrolled && next.paused && next.reason) {
        setFeedback(`Supervision started paused because ${describeBrowserAttentionPause(next.reason)}. Look at the session's tab, then resume.`);
      }
    } catch {
      setFeedback(enrolled ? "Supervision could not be started." : "Supervision could not be stopped.");
    } finally {
      setBusy(false);
    }
  };

  const resume = async () => {
    if (busy || !state?.pauseId || !platform?.resumeBrowserAttentionSupervision) return;
    setBusy(true);
    setFeedback(null);
    try {
      // After a restart the bar may not have a destination yet: read the current one first, so
      // Resume always names the tab and destination the user can see.
      const current =
        state.destination || !platform.queryBrowserAttentionSupervision
          ? state
          : await platform.queryBrowserAttentionSupervision(scope);
      if (!current.pauseId) {
        setState(current);
        return;
      }
      const result = await platform.resumeBrowserAttentionSupervision({
        ...scope,
        pauseId: current.pauseId,
        // The tab and destination this bar displayed; Main compares them with the live tab.
        tabId: current.destination?.tabId ?? tabId,
        displayedUrl: current.destination?.url ?? "",
      });
      setState(result.state);
      if (!result.resumed) {
        setFeedback(REFUSAL_TEXT[result.refusal ?? ""] ?? "Supervision stays paused.");
      }
    } catch {
      setFeedback("Supervision stays paused.");
    } finally {
      setBusy(false);
    }
  };

  const unavailable = state && !state.available;
  const stateLabel = !state
    ? "unknown"
    : unavailable
      ? "unavailable"
      : !state.enrolled
        ? "off"
        : state.paused
          ? "paused"
          : "watching";

  return (
    <div
      className="shrink-0 border-b border-border bg-background-alt px-3 py-2 text-ui-sm"
      data-testid="browser-attention-bar"
      data-attention-state={stateLabel}
      data-attention-reason={state?.reason ?? undefined}
    >
      {unavailable ? (
        <p className="text-foreground-subtle" data-testid="browser-attention-unavailable">
          {UNAVAILABLE_TEXT[state.unavailableReason ?? ""] ?? UNAVAILABLE_TEXT["attention-signal-missing"]}
        </p>
      ) : null}
      {state && !unavailable && !state.enrolled ? (
        <div className="flex items-center gap-2">
          <EyeIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
          <span className="flex-1 text-foreground-subtle">
            Supervise this session: the agent's sensitive browser steps then run only while you watch this tab in this
            window, and pause whenever you leave.
          </span>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void enroll(true)} data-testid="browser-attention-supervise">
            Supervise this session
          </Button>
        </div>
      ) : null}
      {state?.enrolled && !unavailable && !state.paused ? (
        <div className="flex items-center gap-2">
          <EyeIcon aria-hidden className="size-4 shrink-0" />
          <span className="flex-1" data-testid="browser-attention-watching">
            Supervised session: sensitive steps run only while you watch this tab. Switching tabs or windows pauses them.
          </span>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void enroll(false)} data-testid="browser-attention-unenroll">
            Stop supervising
          </Button>
        </div>
      ) : null}
      {state?.enrolled && !unavailable && state.paused ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <PauseCircleIcon aria-hidden className="size-4 shrink-0" />
            <span className="flex-1" data-testid="browser-attention-paused">
              Supervised session paused because {state.reason ? describeBrowserAttentionPause(state.reason) : "attention was lost"}.
              The agent's sensitive steps wait until you resume; switching back is not approval.
            </span>
            <Button type="button" size="sm" disabled={busy} onClick={() => void resume()} data-testid="browser-attention-resume">
              Resume supervised session
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void enroll(false)} data-testid="browser-attention-unenroll">
              Stop supervising
            </Button>
          </div>
          {state.destination ? (
            <p className="text-foreground-subtle" data-testid="browser-attention-destination" data-destination-url={state.destination.url}>
              The tab now shows <strong>{state.destination.title || "(untitled)"}</strong>{" "}
              <span className="break-all">{state.destination.url}</span>. Check it before you resume.
            </p>
          ) : null}
        </div>
      ) : null}
      {feedback ? (
        <p role="status" className="mt-1 text-foreground-subtle" data-testid="browser-attention-feedback">
          {feedback}
        </p>
      ) : null}
    </div>
  );
}
