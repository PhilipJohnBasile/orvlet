/**
 * Settings → Media → Storyboard (specs/video-storyboards-row2643.md, row 2643):
 * Turns a one-paragraph story into a planned shot list (<=2:00 total), generates each shot
 * conditioned on the extracted last frame of the previous shot, lets the user reorder and edit
 * shots before the final render, and joins them into one playable clip.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { IVideoStoryboardService, StoryboardRouteView } from "@orvlet/services";
import {
  formatStoryboardDuration,
  isFinalClipStale,
  reorderStoryboardShots,
  storyboardTotalDurationSeconds,
  validateStoryboardShots,
  VIDEO_STORYBOARD_MAX_SHOTS,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  type MediaWorkspaceRef,
  type StoryboardShot,
  type StoryboardShotEdit,
  type VideoStoryboard,
} from "@orvlet/shared";
import { logger } from "@/logger.js";
import { mediaErrorText } from "./MediaCreateTab.js";
import { DETERMINISTIC_PLANNER_VALUE, StoryboardPlannerCard } from "./StoryboardPlannerCard.js";
import { StoryboardRenderPanel } from "./StoryboardRenderPanel.js";
import { StoryboardShotListCard } from "./StoryboardShotListCard.js";

const POLL_MS = 500;

function toShotEdits(shots: readonly StoryboardShot[]): StoryboardShotEdit[] {
  return shots.map((shot) => ({
    id: shot.id,
    title: shot.title,
    prompt: shot.prompt,
    durationSeconds: shot.durationSeconds,
    cameraNote: shot.cameraNote,
    continuityNote: shot.continuityNote,
  }));
}

export function MediaStoryboardTab({
  service,
  workspace,
}: {
  service: IVideoStoryboardService;
  workspace: MediaWorkspaceRef;
}) {
  const [routes, setRoutes] = useState<StoryboardRouteView[]>([]);
  const [plannerModels, setPlannerModels] = useState<string[]>([]);
  const [storyboards, setStoryboards] = useState<VideoStoryboard[]>([]);
  const [active, setActive] = useState<VideoStoryboard | null>(null);
  const [draftShots, setDraftShots] = useState<StoryboardShot[]>([]);
  const [dirty, setDirty] = useState(false);

  const [story, setStory] = useState("");
  const [title, setTitle] = useState("");
  const [targetSeconds, setTargetSeconds] = useState("12");
  const [routeId, setRouteId] = useState("");
  const [plannerModel, setPlannerModel] = useState(DETERMINISTIC_PLANNER_VALUE);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const epoch = useRef(0);

  const applyLoadedStoryboard = useCallback((storyboard: VideoStoryboard | null) => {
    setActive(storyboard);
    setDraftShots(storyboard ? storyboard.shots : []);
    setDirty(false);
    if (storyboard) setRouteId((current) => storyboard.routeId || current);
  }, []);

  useEffect(() => {
    const token = ++epoch.current;
    void Promise.all([
      service.listRoutes({ workspace }),
      service.listPlannerModels({ workspace }),
      service.list({ workspace }),
    ])
      .then(([nextRoutes, nextModels, nextList]) => {
        if (token !== epoch.current) return;
        setRoutes(nextRoutes);
        setPlannerModels(nextModels);
        setStoryboards(nextList);
        setRouteId((current) => {
          if (current && nextRoutes.some((route) => route.routeId === current)) return current;
          const preferred = nextRoutes.find((route) => route.available && route.generative) ?? nextRoutes.find((route) => route.available);
          return preferred?.routeId ?? nextRoutes[0]?.routeId ?? "";
        });
        applyLoadedStoryboard(nextList[0] ?? null);
      })
      .catch((loadError: unknown) => {
        if (token === epoch.current) setError(mediaErrorText(loadError));
      });
  }, [service, workspace, applyLoadedStoryboard]);

  const isRunning = active?.status === "generating" || active?.status === "joining";
  useEffect(() => {
    if (!isRunning || !active) return;
    const storyboardId = active.id;
    const timer = setInterval(() => {
      service
        .get({ workspace, storyboardId })
        .then((next) => {
          if (!next) return;
          setActive(next);
          setDraftShots(next.shots);
          setDirty(false);
          setStoryboards((list) => list.map((item) => (item.id === next.id ? next : item)));
        })
        .catch((pollError: unknown) => logger.warn("[storyboard] poll failed", pollError));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [isRunning, active?.id, service, workspace]);

  const totalSeconds = useMemo(() => storyboardTotalDurationSeconds(draftShots), [draftShots]);
  const selectedRoute = useMemo(() => routes.find((entry) => entry.routeId === routeId), [routes, routeId]);
  const validationIssues = useMemo(
    () =>
      draftShots.length > 0
        ? validateStoryboardShots(draftShots, {
            maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
            ...(selectedRoute ? { maxShotSeconds: selectedRoute.maxClipSeconds } : {}),
          })
        : [],
    [draftShots, selectedRoute],
  );
  const overCap = totalSeconds > VIDEO_STORYBOARD_MAX_TOTAL_SECONDS + 1e-6;
  const allShotsReady = draftShots.length > 0 && draftShots.every((shot) => shot.status === "ready");
  const finalClipStale = active ? isFinalClipStale({ shots: draftShots, finalClip: active.finalClip }) : false;

  const persistShots = async (nextShots: StoryboardShot[], nextRouteId?: string): Promise<VideoStoryboard | null> => {
    if (!active) return null;
    const issues = validateStoryboardShots(nextShots, { maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS });
    if (issues.length > 0) {
      setError(issues[0]!.message);
      return null;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await service.updateShots({
        workspace,
        storyboardId: active.id,
        ...(nextRouteId ? { routeId: nextRouteId } : {}),
        shots: toShotEdits(nextShots),
      });
      if (!result.ok) {
        setError(result.message);
        return null;
      }
      applyLoadedStoryboard(result.storyboard);
      setStoryboards((list) => list.map((item) => (item.id === result.storyboard.id ? result.storyboard : item)));
      return result.storyboard;
    } catch (saveError) {
      setError(mediaErrorText(saveError));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handlePlan = async () => {
    const trimmedStory = story.trim();
    if (!trimmedStory) return;
    const parsedTarget = Number(targetSeconds);
    if (targetSeconds.trim() && (!Number.isFinite(parsedTarget) || parsedTarget < 1 || parsedTarget > VIDEO_STORYBOARD_MAX_TOTAL_SECONDS)) {
      setError(`Target duration must be between 1 and ${VIDEO_STORYBOARD_MAX_TOTAL_SECONDS} seconds (2:00).`);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await service.plan({
        workspace,
        story: trimmedStory,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(routeId ? { routeId } : {}),
        ...(plannerModel !== DETERMINISTIC_PLANNER_VALUE ? { plannerModel } : {}),
        ...(targetSeconds.trim() ? { targetDurationSeconds: parsedTarget } : {}),
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      applyLoadedStoryboard(result.storyboard);
      setStoryboards((list) => [result.storyboard, ...list.filter((item) => item.id !== result.storyboard.id)]);
      setNotice(`Planned ${result.storyboard.shots.length} shots totaling ${formatStoryboardDuration(storyboardTotalDurationSeconds(result.storyboard.shots))}.`);
    } catch (planError) {
      setError(mediaErrorText(planError));
    } finally {
      setBusy(false);
    }
  };

  const handleReorder = (fromIndex: number, toIndex: number) => {
    if (busy || isRunning || fromIndex === toIndex) return;
    const reordered = reorderStoryboardShots(draftShots, fromIndex, toIndex);
    setDraftShots(reordered);
    setDirty(true);
    void persistShots(reordered).then((saved) => {
      if (saved) setNotice(`Moved shot ${fromIndex + 1} to position ${toIndex + 1}.`);
    });
  };

  const handleAddShot = () => {
    if (!active || busy || isRunning || draftShots.length >= VIDEO_STORYBOARD_MAX_SHOTS) return;
    const room = Math.floor(VIDEO_STORYBOARD_MAX_TOTAL_SECONDS - totalSeconds);
    if (room < 1) {
      setError("Adding another shot would exceed the 2:00 (120 s) clip limit.");
      return;
    }
    let suffix = draftShots.length + 1;
    while (draftShots.some((shot) => shot.id === `shot-${suffix}`)) suffix += 1;
    const added: StoryboardShot = {
      id: `shot-${suffix}`,
      title: `Shot ${draftShots.length + 1}`,
      prompt: `Continuation shot ${draftShots.length + 1} carrying forward the scene and lighting.`,
      durationSeconds: Math.min(4, room),
      cameraNote: "Steady continuation shot",
      continuityNote: `Continue from the final frame of Shot ${draftShots.length}.`,
      status: "planned",
      continuity: { conditionedFromShotId: null, conditionedFromFramePath: null, conditionedFromFrameSha256: null },
    };
    const nextShots = [...draftShots, added];
    setDraftShots(nextShots);
    setDirty(true);
    void persistShots(nextShots);
  };

  const handleGenerate = async (shotId?: string) => {
    if (!active || busy || isRunning) return;
    let target = active;
    if (dirty) {
      const saved = await persistShots(draftShots, routeId || undefined);
      if (!saved) return;
      target = saved;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await service.startGeneration({
        workspace,
        storyboardId: target.id,
        ...(routeId ? { routeId } : {}),
        ...(shotId ? { shotId } : {}),
      });
      if (!result.ok) setError(result.message);
      else applyLoadedStoryboard(result.storyboard);
    } catch (genError) {
      setError(mediaErrorText(genError));
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async () => {
    if (!active || busy || isRunning) return;
    let target = active;
    if (dirty) {
      const saved = await persistShots(draftShots, routeId || undefined);
      if (!saved) return;
      target = saved;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await service.joinClip({ workspace, storyboardId: target.id });
      if (!result.ok) setError(result.message);
      else applyLoadedStoryboard(result.storyboard);
    } catch (joinError) {
      setError(mediaErrorText(joinError));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!active) return;
    setError(null);
    try {
      const result = await service.cancel({ workspace, storyboardId: active.id });
      if (!result.ok) setError(result.message);
      else {
        applyLoadedStoryboard(result.storyboard);
        setNotice(result.storyboard.progressMessage ?? "Canceled; partial files removed.");
      }
    } catch (cancelError) {
      setError(mediaErrorText(cancelError));
    }
  };

  const handleDrop = (index: number, event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const rawFrom = dragIndex ?? Number(event.dataTransfer.getData("text/plain"));
    setDragIndex(null);
    setDropIndex(null);
    if (Number.isInteger(rawFrom) && rawFrom !== index) handleReorder(rawFrom, index);
  };

  return (
    <div className="space-y-4" data-testid="media-storyboard">
      <StoryboardPlannerCard
        story={story}
        title={title}
        targetSeconds={targetSeconds}
        routeId={routeId}
        plannerModel={plannerModel}
        routes={routes}
        plannerModels={plannerModels}
        storyboards={storyboards}
        activeId={active?.id ?? null}
        disabled={busy || isRunning}
        error={error}
        notice={notice}
        onChangeStory={setStory}
        onChangeTitle={setTitle}
        onChangeTargetSeconds={setTargetSeconds}
        onChangeRouteId={setRouteId}
        onChangePlannerModel={setPlannerModel}
        onSelectStoryboard={(id) => applyLoadedStoryboard(storyboards.find((item) => item.id === id) ?? null)}
        onPlan={() => void handlePlan()}
      />

      {active ? (
        <>
          <StoryboardShotListCard
            storyboard={active}
            shots={draftShots}
            totalSeconds={totalSeconds}
            overCap={overCap}
            dirty={dirty}
            disabled={busy || isRunning}
            validationIssues={validationIssues}
            dragIndex={dragIndex}
            dropIndex={dropIndex}
            onMove={handleReorder}
            onChangePrompt={(id, value) => {
              setDraftShots((current) => current.map((item) => (item.id === id ? { ...item, prompt: value } : item)));
              setDirty(true);
            }}
            onChangeDuration={(id, seconds) => {
              setDraftShots((current) => current.map((item) => (item.id === id ? { ...item, durationSeconds: seconds } : item)));
              setDirty(true);
            }}
            onRegenerate={(shotId) => void handleGenerate(shotId)}
            onRemove={(shotId) => {
              if (busy || isRunning || draftShots.length <= 1) return;
              const nextShots = draftShots.filter((item) => item.id !== shotId);
              setDraftShots(nextShots);
              setDirty(true);
              void persistShots(nextShots);
            }}
            onAddShot={handleAddShot}
            onSaveEdits={() => void persistShots(draftShots, routeId || undefined)}
            onDragStart={(idx, event) => {
              setDragIndex(idx);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", String(idx));
            }}
            onDragOver={(idx, event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (dropIndex !== idx) setDropIndex(idx);
            }}
            onDrop={handleDrop}
            onDragEnd={() => {
              setDragIndex(null);
              setDropIndex(null);
            }}
          />

          <StoryboardRenderPanel
            storyboard={active}
            isRunning={isRunning}
            canGenerate={!busy && !isRunning && validationIssues.length === 0 && Boolean(selectedRoute?.available)}
            canJoin={!busy && !isRunning && allShotsReady && !overCap}
            finalClipStale={finalClipStale}
            onGenerate={() => void handleGenerate()}
            onJoin={() => void handleJoin()}
            onCancel={() => void handleCancel()}
          />
        </>
      ) : null}
    </div>
  );
}
