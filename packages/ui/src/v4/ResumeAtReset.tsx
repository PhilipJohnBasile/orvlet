// Resume a task when a provider usage limit resets (row 3181, specs/resume-at-reset.md).
// The banner offers Resume at reset (or a manual Resume when the provider reported no reset time);
// the clock sends one ordinary follow-up when a stored continuation is due. Local scheduling only.
import { CirclePlayIcon, ClockIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SessionErrorInfo } from "@orvlet/shared/orvlet-protocol-v4";
import { limitResetAtMs, planResumeOffer } from "@orvlet/shared/resume-at-reset";
import { isUsageLimitFailure } from "@orvlet/shared/task-loops";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import {
  resumeWorkspaceKey,
  useResumeAtResetStore,
} from "@/sidebar-tasks/resumeAtResetStore.js";

export const RESUME_AT_RESET_CONTINUE_TEXT = "Please continue from where you stopped.";
const CLOCK_MS = 15_000;

function formatReset(time: number): string {
  return new Date(time).toLocaleString();
}

/**
 * The banner above the composer for one task. It reads the provider-reported reset time once per
 * stopped turn, schedules automatically when the setting is on, and lets the user cancel.
 */
export function ResumeAtResetBanner({
  sessionId,
  workspacePath,
  workspaceIdentity,
  phase,
  lastError,
  canStop,
  canOffer,
  busy,
  onContinue,
}: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string | null;
  phase: string;
  lastError: SessionErrorInfo | null;
  canStop: boolean;
  canOffer: boolean;
  busy: boolean;
  onContinue: () => void;
}) {
  const { orvletAgentService } = useServices();
  const workspaceKey = resumeWorkspaceKey(workspacePath, workspaceIdentity);
  const scheduled = useResumeAtResetStore((state) =>
    state.continuations.find((entry) => entry.workspaceKey === workspaceKey && entry.taskId === sessionId),
  );
  const autoDefault = useResumeAtResetStore((state) => state.settings.resumeAtResetDefault);
  const [offer, setOffer] = useState<ReturnType<typeof planResumeOffer>>(null);
  const checkedTurn = useRef<string | null>(null);
  const schedule = (resumeAt: number) =>
    useResumeAtResetStore.getState().schedule({
      workspaceKey,
      taskId: sessionId,
      resumeAt,
      createdAt: Date.now(),
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
    });

  const stoppedOnLimit =
    phase === "error" &&
    !canStop &&
    lastError !== null &&
    isUsageLimitFailure({ code: lastError.code, error: lastError.message });

  const turn = stoppedOnLimit && lastError
    ? JSON.stringify([workspaceKey, sessionId, lastError.at, lastError.code, lastError.message.slice(0, 120)])
    : null;
  useEffect(() => {
    if (!turn) {
      checkedTurn.current = null;
      setOffer(null);
      return;
    }
    if (checkedTurn.current === turn || !canOffer) return;
    setOffer(null);
    let cancelled = false;
    void (async () => {
      let resetAtMs: number | undefined;
      try {
        const result = await orvletAgentService.readProviderRateLimits?.({
          workspacePath,
          ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
          sessionId,
        });
        const now = Date.now();
        resetAtMs = result?.providers
          .map((provider) => limitResetAtMs(provider, now))
          .filter((time): time is number => time !== undefined)
          .sort((a, b) => a - b)[0];
      } catch (error) {
        logger.debug("[resume-at-reset] the provider reset time could not be read", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (cancelled) return;
      const planned = planResumeOffer({
        stoppedOnLimit: true,
        resetAtMs,
        nowMs: Date.now(),
        autoResumeDefault: autoDefault,
      });
      checkedTurn.current = turn;
      setOffer(planned);
      if (planned?.mode === "at-reset" && planned.scheduleAutomatically) {
        schedule(planned.resumeAt);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [autoDefault, canOffer, orvletAgentService, sessionId, turn, workspaceIdentity, workspaceKey, workspacePath]);

  // A later run started by the user (a send, Continue or a restart) cancels the stored continuation.
  useEffect(() => {
    if (canStop && scheduled) useResumeAtResetStore.getState().cancel(workspaceKey, sessionId);
  }, [canStop, scheduled, sessionId, workspaceKey]);

  if (scheduled) {
    return (
      <div role="status" data-testid="resume-at-reset-banner" data-state="scheduled" className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-ui-base text-foreground backdrop-blur-md">
        <ClockIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-foreground-subtle">Resumes automatically at {formatReset(scheduled.resumeAt)}. Nothing is sent before then.</p>
        <Button type="button" size="sm" variant="outline" data-testid="resume-at-reset-cancel" onClick={() => useResumeAtResetStore.getState().cancel(workspaceKey, sessionId)}>
          <XIcon className="size-3.5" /> Cancel
        </Button>
      </div>
    );
  }
  if (!offer || !canOffer || checkedTurn.current !== turn) return null;
  if (offer.mode === "manual") {
    return (
      <div role="status" data-testid="resume-at-reset-banner" data-state="manual" className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-ui-base text-foreground backdrop-blur-md">
        <CirclePlayIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-foreground-subtle">The run stopped on a usage limit and the provider reported no reset time.</p>
        <Button type="button" size="sm" data-testid="resume-at-reset-resume" disabled={busy} onClick={onContinue}>
          Resume
        </Button>
      </div>
    );
  }
  return (
    <div role="status" data-testid="resume-at-reset-banner" data-state="offer" className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-ui-base text-foreground backdrop-blur-md">
      <ClockIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-foreground-subtle">The run stopped on a usage limit. The provider reports a reset at {formatReset(offer.resumeAt)}.</p>
      <Button
        type="button"
        size="sm"
        data-testid="resume-at-reset-schedule"
        disabled={busy}
        onClick={() => schedule(offer.resumeAt)}
      >
        Resume at reset
      </Button>
    </div>
  );
}

/**
 * Sends stored continuations when their reset time passes, including continuations that became due
 * while the app was closed. Mounted once in the app window. A failed send is retried a few times.
 */
export function ResumeAtResetClock() {
  const { orvletTaskService } = useServices();
  const attempts = useRef(new Map<string, number>());
  useEffect(() => {
    let disposed = false;
    const tick = async () => {
      const due = useResumeAtResetStore.getState().takeDue(Date.now());
      for (const entry of due) {
        if (disposed) return;
        const key = `${entry.workspaceKey}\u0000${entry.taskId}`;
        const workspacePath = entry.workspacePath ?? entry.workspaceKey;
        try {
          await orvletTaskService.resumeTask({
            taskId: entry.taskId,
            workspacePath,
            ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
          });
          await orvletTaskService.sendPrompt({
            taskId: entry.taskId,
            workspacePath,
            ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
            traceId: crypto.randomUUID() as never,
            content: RESUME_AT_RESET_CONTINUE_TEXT,
            clientMode: "desktop-continuous",
          });
          attempts.current.delete(key);
        } catch (error) {
          const count = (attempts.current.get(key) ?? 0) + 1;
          attempts.current.set(key, count);
          logger.warn("[resume-at-reset] the continuation was not sent", {
            taskId: entry.taskId,
            attempt: count,
            error: error instanceof Error ? error.message : String(error),
          });
          if (count < 3) useResumeAtResetStore.getState().retryLater(entry);
        }
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), CLOCK_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [orvletTaskService]);
  return null;
}
