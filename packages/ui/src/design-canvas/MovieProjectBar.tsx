/* oxlint-disable eslint(max-lines) -- The movie bar keeps the project list, detail, shot editing and generation controls in one surface so state ownership stays singular; the accessible Select controls add lines over the raw selects they replaced. */
// Movie projects on the design canvas (specs/movie-projects.md, "Interface"): scenes and shots with
// imported or generated clips, references, captions, soundtrack, timeline warnings and export.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MovieShot } from "@orvlet/shared/movie-project";
import type { MovieEdit } from "@orvlet/shared/movie-project-edits";
import type { MovieDetail, MovieExportReport, MovieSummary } from "@orvlet/shared/movie-project-timeline";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { CommitInput, NarrationControl, fieldClass, randomId } from "./MovieControls.js";

export function MovieProjectBar({ tab }: { tab: ArtifactSidePaneTab }) {
  const platform = usePlatform();
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const scope = useMemo(
    () => ({
      taskId: tab.taskId,
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [movies, setMovies] = useState<MovieSummary[]>([]);
  const [movieId, setMovieId] = useState("");
  const [detail, setDetail] = useState<MovieDetail | null>(null);
  const [routeId, setRouteId] = useState("");
  const [newTitle, setNewTitle] = useState("Untitled movie");
  const [blackGaps, setBlackGaps] = useState(false);
  const [report, setReport] = useState<MovieExportReport | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // The running generation, narration or export, so Cancel can name it.
  const [activeJob, setActiveJob] = useState<{ movieId: string; jobId: string } | null>(null);
  // Edits run one at a time against the newest revision, so quick successive edits never go stale.
  const detailRef = useRef<MovieDetail | null>(null);
  detailRef.current = detail;
  const queue = useRef<Promise<void>>(Promise.resolve());

  const refreshList = useCallback(async () => {
    if (!artifactService?.listMovieProjects) return;
    try {
      const listed = await artifactService.listMovieProjects(scope);
      setMovies(listed);
      setMovieId((current) => (listed.some((entry) => entry.id === current) ? current : listed.find((entry) => !entry.invalid)?.id ?? ""));
    } catch (error) {
      logger.warn("[movie-projects] listing failed", error);
    }
  }, [artifactService, scope]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useEffect(() => {
    setReport(null);
    setMessage("");
    if (!movieId || !artifactService?.readMovieProject) {
      setDetail(null);
      return;
    }
    let active = true;
    void artifactService
      .readMovieProject({ ...scope, movieId })
      .then((read) => active && setDetail(read))
      .catch((error) => active && setMessage(error instanceof Error ? error.message : String(error)));
    return () => {
      active = false;
    };
  }, [artifactService, movieId, scope]);

  useEffect(() => {
    const first = detail?.routes.find((route) => route.available);
    setRouteId((current) => (detail?.routes.some((route) => route.id === current && route.available) ? current : first?.id ?? ""));
  }, [detail]);

  if (!artifactService?.createMovieProject) return null;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage(text);
      toast(text, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const apply = (edit: MovieEdit) => {
    const run = queue.current.then(() =>
      act(async () => {
        const current = detailRef.current;
        if (!current) return;
        const next = await artifactService.editMovieProject!({
          ...scope,
          movieId: current.movie.id,
          expectedRev: current.movie.rev,
          edit,
        });
        detailRef.current = next;
        setDetail(next);
        void refreshList();
      }),
    );
    queue.current = run;
    return run;
  };

  const operate = (operation: Parameters<NonNullable<typeof artifactService.runMovieOperation>>[0]["operation"]) => {
    const run = queue.current.then(() =>
      act(async () => {
        const current = detailRef.current;
        if (!current) return;
        const withJob =
          operation.type === "generate" || operation.type === "narrate" ? { ...operation, jobId: randomId("job") } : operation;
        if ("jobId" in withJob && withJob.jobId) setActiveJob({ movieId: current.movie.id, jobId: withJob.jobId });
        let result;
        try {
          result = await artifactService.runMovieOperation!({ ...scope, movieId: current.movie.id, operation: withJob });
        } finally {
          setActiveJob(null);
        }
        detailRef.current = result.detail;
        setDetail(result.detail);
        setMessage(result.outcome && !result.outcome.ok ? (result.outcome.reason ?? "The clip could not be made.") : "");
        void refreshList();
      }),
    );
    queue.current = run;
    return run;
  };

  const choose = async (): Promise<string | null> => (await platform.selectFile()) ?? null;
  const chooseThen = (work: (sourcePath: string) => Promise<void>) =>
    act(async () => {
      const sourcePath = await choose();
      if (sourcePath) await work(sourcePath);
    });

  const create = () =>
    act(async () => {
      const created = await artifactService.createMovieProject!({ ...scope, title: newTitle });
      await refreshList();
      setMovieId(created.movie.id);
      setDetail(created);
    });

  const exportMovie = () =>
    act(async () => {
      if (!detail) return;
      setReport(null);
      const jobId = randomId("job");
      setActiveJob({ movieId: detail.movie.id, jobId });
      let result;
      try {
        result = await artifactService.exportMovieProject!({
          ...scope,
          movieId: detail.movie.id,
          gapPolicy: blackGaps ? "black" : "refuse",
          jobId,
        });
      } finally {
        setActiveJob(null);
      }
      setReport(result);
      setDetail(await artifactService.readMovieProject!({ ...scope, movieId: detail.movie.id }));
    });

  const cancelJob = () => {
    if (!activeJob || !artifactService.cancelMovieOperation) return;
    void artifactService.cancelMovieOperation({ ...scope, ...activeJob }).catch((error) => {
      logger.warn("[movie-projects] cancel failed", error);
    });
  };

  const timelineOf = (shotId: string) => detail?.timeline.shots.find((entry) => entry.shotId === shotId);
  const route = detail?.routes.find((entry) => entry.id === routeId);
  const selected = movies.find((entry) => entry.id === movieId);

  const renderShot = (shot: MovieShot, sceneId: string, index: number, count: number) => {
    const entry = timelineOf(shot.id);
    const imageReferences = detail!.movie.references;
    return (
      <li key={shot.id} className="space-y-0.5 rounded border border-border p-1" data-testid="movie-shot" data-shot-id={shot.id}>
        <div className="flex flex-wrap items-center gap-1">
          <CommitInput label="Shot title" testId="movie-shot-title" value={shot.title} className="w-32" onCommit={(title) => void apply({ type: "updateShot", shotId: shot.id, title })} />
          <CommitInput
            label="Shot seconds"
            testId="movie-shot-seconds"
            type="number"
            value={String(shot.durationSeconds)}
            className="w-16"
            onCommit={(value) => void apply({ type: "updateShot", shotId: shot.id, durationSeconds: Number(value) })}
          />
          <span className="text-foreground-subtle" data-testid="movie-shot-state">
            {entry ? `${entry.state} ${entry.startSeconds.toFixed(1)}–${entry.endSeconds.toFixed(1)} s` : ""}
          </span>
          {entry && entry.conform.length > 0 ? (
            <span className="text-foreground-subtle" data-testid="movie-shot-conform">
              {entry.conform
                .map((action) =>
                  action.kind === "trim" ? `trim ${action.fromSeconds}→${action.toSeconds} s`
                  : action.kind === "pad" ? `hold last frame ${action.fromSeconds}→${action.toSeconds} s`
                  : action.kind === "fps" ? `fps ${action.from}→${action.to}`
                  : action.kind === "scale" ? `scale ${action.from.width}x${action.from.height}→${action.to.width}x${action.to.height}`
                  : "silent")
                .join(", ")}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <CommitInput label="Shot prompt" testId="movie-shot-prompt" value={shot.prompt} className="w-56" onCommit={(prompt) => void apply({ type: "updateShot", shotId: shot.id, prompt })} />
          <CommitInput label="Shot caption" testId="movie-shot-caption" value={shot.caption ?? ""} className="w-48" onCommit={(caption) => void apply({ type: "updateShot", shotId: shot.id, caption })} />
        </div>
        <NarrationControl
          shot={shot}
          available={Boolean(detail!.narrationAvailable)}
          busy={busy}
          onSpeak={(text) => void operate({ type: "narrate", shotId: shot.id, text })}
          onClear={() => void apply({ type: "clearNarration", shotId: shot.id })}
        />
        <div className="flex flex-wrap items-center gap-1">
          {imageReferences.map((reference) => (
            <label key={reference.id} className="flex items-center gap-0.5">
              <input
                type="checkbox"
                data-testid="movie-shot-reference"
                checked={shot.referenceIds.includes(reference.id)}
                disabled={busy}
                onChange={(event) =>
                  void apply({
                    type: "updateShot",
                    shotId: shot.id,
                    referenceIds: event.target.checked
                      ? [...shot.referenceIds, reference.id]
                      : shot.referenceIds.filter((id) => id !== reference.id),
                  })
                }
              />
              <span>{reference.name}</span>
            </label>
          ))}
          <Select
            value={toSelectValue(shot.activeRevisionId ?? "")}
            disabled={busy || shot.revisions.length === 0}
            onValueChange={(value) => void apply({ type: "selectRevision", shotId: shot.id, revisionId: fromSelectValue(value) })}
          >
            <SelectTrigger aria-label="Revision" data-testid="movie-shot-revision" className="justify-between">
              <SelectValue placeholder="No clip" />
            </SelectTrigger>
            <SelectContent>
              {shot.revisions.length === 0 ? <SelectItem value={toSelectValue("")}>No clip</SelectItem> : null}
              {shot.revisions.map((revision, number) => (
                <SelectItem key={revision.id} value={revision.id}>
                  {`#${number + 1} ${revision.kind === "generated" ? `generated (seed ${revision.seed})` : `imported ${revision.originalName ?? ""}`}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="xs" variant="outline" disabled={busy} data-testid="movie-shot-import" onClick={() => void chooseThen((sourcePath) => operate({ type: "import", shotId: shot.id, sourcePath }))}>
            Import clip…
          </Button>
          <Button size="xs" variant="outline" disabled={busy || !routeId} data-testid="movie-shot-generate" onClick={() => void operate({ type: "generate", shotId: shot.id, routeId })}>
            {shot.revisions.some((revision) => revision.kind === "generated") ? "Regenerate" : "Generate"}
          </Button>
          <Button size="xs" variant="outline" disabled={busy || index === 0} onClick={() => void apply({ type: "moveShot", shotId: shot.id, toSceneId: sceneId, toIndex: index - 1 })}>
            Up
          </Button>
          <Button size="xs" variant="outline" disabled={busy || index === count - 1} onClick={() => void apply({ type: "moveShot", shotId: shot.id, toSceneId: sceneId, toIndex: index + 1 })}>
            Down
          </Button>
          <Button size="xs" variant="outline" disabled={busy} data-testid="movie-shot-remove" onClick={() => void apply({ type: "removeShot", shotId: shot.id })}>
            Remove
          </Button>
        </div>
        {shot.lastFailure ? (
          <p className="text-foreground-subtle" data-testid="movie-shot-failure">
            Failed: {shot.lastFailure.reason}
          </p>
        ) : null}
      </li>
    );
  };

  return (
    <details className="border-b border-border px-2 py-1 text-ui-sm" data-testid="movie-projects">
      <summary className="cursor-pointer text-foreground-subtle">Movie</summary>
      <div className="space-y-1 py-1">
        <div className="flex flex-wrap items-center gap-1">
          <Select value={toSelectValue(movieId)} onValueChange={(value) => setMovieId(fromSelectValue(value))}>
            <SelectTrigger aria-label="Movie" data-testid="movie-select" className="justify-between">
              <SelectValue placeholder="No movies" />
            </SelectTrigger>
            <SelectContent>
              {movies.length === 0 ? <SelectItem value={toSelectValue("")}>No movies</SelectItem> : null}
              {movies.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.invalid ? `${entry.title} (unreadable)` : `${entry.title} (${entry.shots} shots, ${entry.totalSeconds.toFixed(1)} s)`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <input aria-label="New movie title" className={`${fieldClass} w-40`} value={newTitle} onChange={(event) => setNewTitle(event.target.value)} data-testid="movie-new-title" />
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void create()} data-testid="movie-create">
            New movie
          </Button>
        </div>
        {selected?.invalid ? <p data-testid="movie-invalid">{selected.invalid}</p> : null}
        {detail ? (
          <>
            <textarea
              aria-label="Script"
              data-testid="movie-script"
              className={`${fieldClass} h-16 w-full`}
              defaultValue={detail.movie.script}
              key={`script-${detail.movie.id}-${detail.movie.rev}`}
              onBlur={(event) => {
                if (event.target.value !== detail.movie.script) void apply({ type: "setScript", script: event.target.value });
              }}
            />
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-foreground-subtle">Route</span>
              <Select value={toSelectValue(routeId)} onValueChange={(value) => setRouteId(fromSelectValue(value))}>
                <SelectTrigger aria-label="Generator route" data-testid="movie-route" className="justify-between">
                  <SelectValue placeholder="Select a route" />
                </SelectTrigger>
                <SelectContent>
                  {detail.routes.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id} disabled={!entry.available}>
                      {entry.available ? entry.label : `${entry.label} (unavailable)`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {route ? (
                <span className="text-foreground-subtle" data-testid="movie-route-note">
                  {route.note} Longest clip: {route.maxClipSeconds} s.
                  {route.traits
                    ? ` Declared: ${route.traits.videoModel ? "video model" : "not a video model"}, ${route.traits.referenceImages ? "uses image references" : "ignores image references"}, ${route.traits.audio ? "makes audio" : "no audio"}.`
                    : ""}
                  {route.kind === "external" ? " This route may contact a service outside this Mac." : ""}
                </span>
              ) : null}
              {activeJob && activeJob.movieId === detail.movie.id ? (
                <Button size="xs" variant="outline" data-testid="movie-cancel" onClick={cancelJob}>
                  Cancel
                </Button>
              ) : null}
            </div>
            {detail.routeConfigProblem ? <p data-testid="movie-route-problem">{detail.routeConfigProblem}</p> : null}
            <ul className="space-y-1">
              {detail.movie.scenes.map((scene, sceneIndex) => (
                <li key={scene.id} className="space-y-1 border-l-2 border-border pl-1" data-testid="movie-scene" data-scene-id={scene.id}>
                  <div className="flex flex-wrap items-center gap-1">
                    <CommitInput label="Scene title" testId="movie-scene-title" value={scene.title} className="w-40" onCommit={(title) => void apply({ type: "updateScene", sceneId: scene.id, title })} />
                    <Button size="xs" variant="outline" disabled={busy} data-testid="movie-add-shot" onClick={() => void apply({ type: "addShot", id: randomId("shot"), sceneId: scene.id, title: `Shot ${scene.shots.length + 1}`, durationSeconds: 4 })}>
                      Add shot
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy || sceneIndex === 0} onClick={() => void apply({ type: "moveScene", sceneId: scene.id, toIndex: sceneIndex - 1 })}>
                      Up
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => void apply({ type: "removeScene", sceneId: scene.id })}>
                      Remove scene
                    </Button>
                  </div>
                  <ul className="space-y-1">{scene.shots.map((shot, index) => renderShot(shot, scene.id, index, scene.shots.length))}</ul>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-1">
              <Button size="xs" variant="outline" disabled={busy} data-testid="movie-add-scene" onClick={() => void apply({ type: "addScene", id: randomId("scene"), title: `Scene ${detail.movie.scenes.length + 1}` })}>
                Add scene
              </Button>
              <Button size="xs" variant="outline" disabled={busy} data-testid="movie-add-reference" onClick={() => void chooseThen((sourcePath) => operate({ type: "addReference", sourcePath }))}>
                Add reference…
              </Button>
              <Button size="xs" variant="outline" disabled={busy} data-testid="movie-soundtrack" onClick={() => void chooseThen((sourcePath) => operate({ type: "setSoundtrack", sourcePath }))}>
                Soundtrack…
              </Button>
              {detail.movie.soundtrack ? (
                <span data-testid="movie-soundtrack-name">{detail.movie.soundtrack.originalName} ({detail.movie.soundtrack.gainDb} dB)</span>
              ) : null}
              {detail.movie.references.map((reference) => (
                <span key={reference.id} className="flex items-center gap-0.5" data-testid="movie-reference">
                  {reference.name} ({reference.kind}, {reference.mediaKind})
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => void apply({ type: "removeReference", referenceId: reference.id })}>
                    Remove
                  </Button>
                </span>
              ))}
            </div>
            <div data-testid="movie-timeline">
              <p>
                {detail.timeline.shots.length} shots, {detail.timeline.totalSeconds.toFixed(1)} s, {detail.timeline.ready} ready, {detail.timeline.gaps} gaps, {detail.timeline.failed} failed.
                {detail.timeline.exceedsSingleClip
                  ? " Longer than any one clip a route can make: this is a composition of clips, not one uninterrupted generation."
                  : ""}
              </p>
              <ul>
                {detail.timeline.warnings.map((warning, index) => (
                  <li key={`${warning.kind}-${warning.shotId}-${index}`} className="text-foreground-subtle" data-testid="movie-warning" data-kind={warning.kind}>
                    {warning.message}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <label className="flex items-center gap-0.5">
                <input type="checkbox" checked={blackGaps} onChange={(event) => setBlackGaps(event.target.checked)} data-testid="movie-black-gaps" />
                Black for gaps
              </label>
              <Button size="xs" variant="outline" disabled={busy} data-testid="movie-export" onClick={() => void exportMovie()}>
                Export movie
              </Button>
            </div>
            {report ? (
              <p data-testid="movie-export-report">
                {report.reused ? "Reused" : "Exported"} {report.outputPath} ({report.totalSeconds.toFixed(2)} s, {report.verification.width}x{report.verification.height} at {report.verification.fps} fps, sha256 {report.sha256.slice(0, 12)}).
              </p>
            ) : null}
          </>
        ) : null}
        {message ? <p data-testid="movie-message">{message}</p> : null}
      </div>
    </details>
  );
}
