// Replay… / Export replay… / Open replay file… (specs/session-replay.md): a read-only player of a
// recorded task. It reads the replay once from the Host that owns the task's workspace (or from a
// file) and keeps it in memory; it never sends anything to the task.
import { useCallback, useEffect, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { DownloadIcon, PauseIcon, PlayIcon, RotateCcwIcon, SkipBackIcon, SkipForwardIcon, ChevronsRightIcon } from "lucide-react";
import type { SessionReplay } from "@orvlet/shared/session-replay";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";
import { SessionReplayView } from "@/replay/SessionReplayView.js";
import {
  initialReplayPlayerState,
  REPLAY_SPEEDS,
  replayPlayerReducer,
  replayStepIntervalMs,
  serializeSessionReplay,
  sessionReplayFileName,
} from "@/replay/sessionReplayPlayer.js";

export type SessionReplaySource =
  | { kind: "task"; taskId: string; title?: string; target: EvidenceWorkspaceTarget; exportOnLoad?: true }
  | { kind: "file"; replay: SessionReplay; fileName: string };

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

function useTaskReplay(
  source: Extract<SessionReplaySource, { kind: "task" }>,
): { replay: SessionReplay | null; error: string | null } {
  const { target, taskId, title } = source;
  const services = useWorkspaceServices(target.workspacePath, target.remoteSessionId ?? null, target.workspaceIdentity ?? null);
  const service = services.replayService;
  const [state, setState] = useState<{ replay: SessionReplay | null; error: string | null }>({ replay: null, error: null });
  const workspacePath = target.workspacePath;
  const workspaceIdentity = target.workspaceIdentity;
  useEffect(() => {
    if (!service) {
      setState({ replay: null, error: "This host does not support replays." });
      return;
    }
    let cancelled = false;
    service
      .getReplay({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        taskId,
        ...(title ? { title } : {}),
      })
      .then(
        (replay) => {
          if (!cancelled) setState({ replay, error: null });
        },
        (error: unknown) => {
          if (cancelled) return;
          logger.warn("[replay] reading the replay failed", { taskId });
          setState({ replay: null, error: errorText(error) });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [service, taskId, title, workspacePath, workspaceIdentity]);
  return state;
}

function TaskReplayDialog({
  source,
  onClose,
}: {
  source: Extract<SessionReplaySource, { kind: "task" }>;
  onClose: () => void;
}) {
  const { replay, error } = useTaskReplay(source);
  return <ReplayPlayerDialog source={source} replay={replay} error={error} onClose={onClose} />;
}

export function SessionReplayDialog({ source, onClose }: { source: SessionReplaySource; onClose: () => void }) {
  return source.kind === "task" ? (
    <TaskReplayDialog source={source} onClose={onClose} />
  ) : (
    <ReplayPlayerDialog source={source} replay={source.replay} error={null} onClose={onClose} />
  );
}

function ReplayPlayerDialog({
  source,
  replay,
  error,
  onClose,
}: {
  source: SessionReplaySource;
  replay: SessionReplay | null;
  error: string | null;
  onClose: () => void;
}) {
  const platform = usePlatform();
  const [player, dispatch] = useReducer(replayPlayerReducer, undefined, () => initialReplayPlayerState());
  const exportedOnLoad = useRef(false);
  const steps = replay?.steps ?? [];

  useEffect(() => {
    dispatch({ type: "load", total: replay?.steps.length ?? 0 });
  }, [replay]);

  // The player's own clock: one step per interval, never the recorded durations.
  useEffect(() => {
    if (!player.playing) return;
    const handle = setTimeout(
      () => dispatch({ type: "tick" }),
      replayStepIntervalMs(steps[player.position + 1], player.speed),
    );
    return () => clearTimeout(handle);
  }, [player.playing, player.position, player.speed, steps]);

  const save = useCallback(async () => {
    if (!replay) return;
    if (!platform.saveFile) {
      toast("Saving files is not available here.", { variant: "warning" });
      return;
    }
    try {
      const data = new TextEncoder().encode(serializeSessionReplay(replay));
      const result = await platform.saveFile({
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
        suggestedName: sessionReplayFileName(replay.title, new Date()),
      });
      if (result.canceled) return;
      if (!result.success) throw new Error(result.error ?? "save failed");
      toast("Saved the replay.");
    } catch (saveError) {
      logger.warn("[replay] export failed", { error: errorText(saveError) });
      toast("The replay could not be saved.", { variant: "warning" });
    }
  }, [platform, replay]);

  useEffect(() => {
    if (source.kind !== "task" || !source.exportOnLoad || !replay || exportedOnLoad.current) return;
    exportedOnLoad.current = true;
    void save();
  }, [replay, save, source]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "BUTTON" || tag === "SELECT") return;
    if (event.key === " ") {
      event.preventDefault();
      dispatch({ type: "toggle" });
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      dispatch({ type: "next" });
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      dispatch({ type: "previous" });
    }
  };

  const title = replay?.title ?? (source.kind === "task" ? source.title : undefined) ?? "Replay";
  const recorded = replay?.recordedAt ? new Date(replay.recordedAt).toLocaleString() : null;
  const description =
    source.kind === "file"
      ? `From file ${source.fileName}${recorded ? ` · recorded ${recorded}` : ""}. Read-only: nothing is run again.`
      : `Recorded steps of this task${recorded ? ` up to ${recorded}` : ""}. Read-only: no tool runs and no model is called.`;
  const omitted = replay?.omitted;
  const omittedText = omitted
    ? [
        omitted.steps ? `${omitted.steps} later steps` : null,
        omitted.subagents ? `${omitted.subagents} subagents` : null,
        omitted.subagentSteps ? `${omitted.subagentSteps} subagent steps` : null,
      ]
        .filter(Boolean)
        .join(", ")
    : "";
  const disabled = steps.length === 0;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        className="flex h-[85vh] flex-col gap-3 sm:max-w-4xl"
        data-testid="session-replay-dialog"
        onKeyDown={onKeyDown}
      >
        <DialogHeader>
          <DialogTitle>Replay: {title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label="Replay controls">
          <Button type="button" variant="ghost" size="sm" aria-label="Restart" disabled={disabled} onClick={() => dispatch({ type: "restart" })} data-testid="session-replay-restart">
            <RotateCcwIcon />
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="Previous step" disabled={disabled} onClick={() => dispatch({ type: "previous" })} data-testid="session-replay-previous">
            <SkipBackIcon />
          </Button>
          <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => dispatch({ type: "toggle" })} data-testid="session-replay-play">
            {player.playing ? <PauseIcon /> : <PlayIcon />}
            {player.playing ? "Pause" : "Play"}
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="Next step" disabled={disabled} onClick={() => dispatch({ type: "next" })} data-testid="session-replay-next">
            <SkipForwardIcon />
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => dispatch({ type: "end" })} data-testid="session-replay-end">
            <ChevronsRightIcon />
            Show all
          </Button>
          <div role="radiogroup" aria-label="Speed" className="ml-2 flex gap-0.5">
            {REPLAY_SPEEDS.map((speed) => (
              <button
                key={speed}
                type="button"
                role="radio"
                aria-checked={player.speed === speed}
                onClick={() => dispatch({ type: "speed", speed })}
                data-testid={`session-replay-speed-${speed}`}
                className={cn(
                  "h-7 rounded-lg px-2 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground",
                  player.speed === speed && "bg-selected text-foreground",
                )}
              >
                {speed}×
              </button>
            ))}
          </div>
          <span className="ml-auto text-ui-sm tabular-nums text-foreground-subtle" data-testid="session-replay-position">
            {steps.length ? `${player.position + 1} of ${steps.length}` : ""}
          </span>
          {platform.saveFile ? (
            <Button type="button" variant="ghost" size="sm" disabled={!replay} onClick={() => void save()} data-testid="session-replay-export">
              <DownloadIcon />
              Export replay…
            </Button>
          ) : null}
        </div>
        <input
          type="range"
          min={0}
          max={Math.max(0, steps.length - 1)}
          value={Math.max(0, player.position)}
          disabled={disabled}
          aria-label="Position"
          onChange={(event) => dispatch({ type: "seek", position: Number(event.target.value) })}
          className="w-full"
          data-testid="session-replay-slider"
        />
        {omittedText ? (
          <p className="text-ui-sm text-foreground-subtle">This replay leaves out {omittedText} (size limits).</p>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {error ? (
            <p role="alert" className="py-8 text-center text-ui-base text-foreground-subtle">
              {error}
            </p>
          ) : replay ? (
            <SessionReplayView steps={steps} position={player.position} />
          ) : (
            <p className="py-8 text-center text-ui-base text-foreground-subtle">Reading the recorded task…</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
