/**
 * Read-only view of a sound project in the preview pane (specs/sound-timeline.md "Desktop preview").
 * It never writes the project: editing stays in `orvlet sound`. Playback reads the project's own asset
 * files through `readBytes`; "Preview mix" renders the same pure mixdown the CLI exports.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SoundAsset, SoundProject } from "@orvlet/shared/sound-project";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  SoundPreviewError,
  layoutSoundTimeline,
  parseSoundProject,
  renderSoundMixPreview,
  soundAssetPath,
  type SoundMixPreview,
} from "@/lib/soundProjectPreview.js";

interface SoundProjectPreviewContentProps {
  /** The project file's text and path (assets resolve next to it). */
  content: string;
  path: string;
  readBytes: (path: string) => Promise<Uint8Array>;
  /** Shown when the text is not a sound project. */
  fallback: React.ReactNode;
}

function useObjectUrl(bytes: Uint8Array | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes) {
      setUrl(null);
      return undefined;
    }
    const next = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "audio/wav" }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes]);
  return url;
}

function formatLufs(value: number | null | undefined): string {
  return value === null || value === undefined ? "silent" : `${value} LUFS`;
}

function AssetRow({ asset, project, projectPath, readBytes }: { asset: SoundAsset; project: SoundProject; projectPath: string; readBytes: SoundProjectPreviewContentProps["readBytes"] }) {
  const { intl } = useOrvletIntl();
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = useObjectUrl(bytes);
  const load = useCallback(async () => {
    setError(null);
    try {
      setBytes(await readBytes(soundAssetPath(projectPath, asset.file)));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [asset.file, projectPath, readBytes]);
  const used = project.clips.filter((clip) => clip.assetId === asset.id).length;
  return (
    <li className="flex flex-col gap-1 border-b border-border py-2" data-testid={`sound-asset-${asset.id}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium">{asset.id}</span>
        <span className="text-foreground-subtle">{asset.source.kind}</span>
        <span className="text-foreground-subtle">{asset.durationSeconds.toFixed(3)} s</span>
        <span data-testid={`sound-asset-levels-${asset.id}`} className="text-foreground-subtle">
          {intl.formatMessage({ id: "soundPreview.levels" }, { peak: asset.peakDbfs, rms: asset.rmsDbfs, lufs: formatLufs(asset.integratedLufs) })}
        </span>
        {asset.loopable ? <span className="text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.loopSeam" }, { ratio: asset.loop?.seamDeltaRatio ?? 0 })}</span> : null}
        <span className="text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.usedBy" }, { count: used })}</span>
      </div>
      <div className="text-foreground-subtle">
        {intl.formatMessage({ id: "soundPreview.provenance" }, { route: asset.provenance.routeId, model: asset.provenance.model ?? intl.formatMessage({ id: "soundPreview.noModel" }) })}
        {asset.source.prompt ? ` - "${asset.source.prompt}"` : ""}
      </div>
      <div className="flex items-center gap-2">
        {url ? (
          <audio controls className="h-8 w-full max-w-md" src={url} data-testid={`sound-asset-audio-${asset.id}`} />
        ) : (
          <Button size="sm" variant="outline" onClick={() => void load()} data-testid={`sound-play-${asset.id}`}>
            {intl.formatMessage({ id: "soundPreview.loadPlayer" })}
          </Button>
        )}
        {error ? <span className="text-destructive" role="alert">{error}</span> : null}
      </div>
    </li>
  );
}

export function SoundProjectPreviewContent({ content, path, readBytes, fallback }: SoundProjectPreviewContentProps) {
  const { intl } = useOrvletIntl();
  const parsed = useMemo(() => parseSoundProject(content), [content]);
  const layout = useMemo(() => (parsed ? layoutSoundTimeline(parsed.project) : null), [parsed]);
  const [mix, setMix] = useState<SoundMixPreview | null>(null);
  const [mixError, setMixError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const mixUrl = useObjectUrl(mix?.wav ?? null);
  const generation = useRef(0);
  useEffect(() => {
    generation.current += 1;
    setMix(null);
    setMixError(null);
  }, [content, path]);
  const renderMix = useCallback(async () => {
    if (!parsed) return;
    const mine = ++generation.current;
    setRendering(true);
    setMixError(null);
    try {
      const result = await renderSoundMixPreview(parsed.project, (file) => readBytes(soundAssetPath(path, file)));
      if (generation.current === mine) setMix(result);
    } catch (failure) {
      if (generation.current === mine) setMixError(failure instanceof SoundPreviewError || failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (generation.current === mine) setRendering(false);
    }
  }, [parsed, path, readBytes]);
  if (!parsed || !layout) return <>{fallback}</>;
  const { project, problems } = parsed;
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-4 text-ui-base" data-testid="sound-project-preview">
      <header className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-ui-lg font-semibold" data-testid="sound-project-name">{project.name}</h2>
        <span className="text-foreground-subtle">
          {intl.formatMessage({ id: "soundPreview.summary" }, { rate: project.sampleRate, seconds: layout.totalSeconds.toFixed(2), tracks: project.tracks.length, clips: project.clips.length })}
        </span>
      </header>
      {problems.length > 0 ? (
        <ul className="list-disc pl-5 text-destructive" role="alert" data-testid="sound-project-problems">
          {problems.map((problem) => <li key={problem}>{problem}</li>)}
        </ul>
      ) : null}
      <section aria-label={intl.formatMessage({ id: "soundPreview.timeline" })} className="flex flex-col gap-1" data-testid="sound-timeline">
        <div className="relative ml-28 h-5 border-b border-border text-foreground-subtle" aria-hidden="true">
          {layout.ticks.map((tick) => (
            <span key={tick.seconds} className="absolute top-0 text-ui-xs" style={{ left: `${tick.percent}%` }}>{tick.seconds}s</span>
          ))}
        </div>
        {layout.lanes.length === 0 ? <p className="text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.noTracks" })}</p> : null}
        {layout.lanes.map((lane) => (
          <div key={lane.trackId} className="flex items-center gap-2" data-testid={`sound-track-${lane.trackId}`}>
            <div className="w-26 shrink-0 truncate" title={lane.name}>
              {lane.name}
              {lane.muted ? <span className="ml-1 text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.muted" })}</span> : null}
            </div>
            <div className="relative h-8 flex-1 rounded-sm bg-surface">
              {lane.clips.map(({ clip, leftPercent, widthPercent, fadeInPercent, fadeOutPercent }) => (
                <div
                  key={clip.id}
                  data-testid={`sound-clip-${clip.id}`}
                  data-start-seconds={clip.startSeconds}
                  data-duration-seconds={clip.durationSeconds}
                  data-loop={clip.loop ? "true" : "false"}
                  data-fade-in-seconds={clip.fadeInSeconds}
                  data-fade-out-seconds={clip.fadeOutSeconds}
                  title={intl.formatMessage({ id: "soundPreview.clipTitle" }, { id: clip.id, asset: clip.assetId, start: clip.startSeconds, duration: clip.durationSeconds, gain: clip.gainDb, fadeIn: clip.fadeInSeconds, fadeOut: clip.fadeOutSeconds })}
                  className={`absolute top-1 bottom-1 overflow-hidden rounded-sm border border-border ${lane.muted ? "opacity-40" : ""} ${clip.loop ? "bg-surface-hover" : "bg-primary/30"}`}
                  style={{ left: `${leftPercent}%`, width: `${widthPercent}%` }}
                >
                  <div className="absolute inset-y-0 left-0 bg-background/60" style={{ width: `${fadeInPercent}%` }} aria-hidden="true" />
                  <div className="absolute inset-y-0 right-0 bg-background/60" style={{ width: `${fadeOutPercent}%` }} aria-hidden="true" />
                  <span className="relative px-1 text-ui-xs">{clip.loop ? "~ " : ""}{clip.assetId}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </section>
      <section className="flex flex-col gap-2" data-testid="sound-mix-section">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void renderMix()} disabled={rendering || project.clips.length === 0} data-testid="sound-mix-preview">
            {rendering ? intl.formatMessage({ id: "soundPreview.rendering" }) : intl.formatMessage({ id: "soundPreview.previewMix" })}
          </Button>
          {mixError ? <span className="text-destructive" role="alert" data-testid="sound-mix-error">{mixError}</span> : null}
        </div>
        {mix && mixUrl ? (
          <div className="flex flex-col gap-1" data-testid="sound-mix-result">
            <audio controls className="h-8 w-full max-w-md" src={mixUrl} data-testid="sound-mix-audio" />
            <span className="text-foreground-subtle" data-testid="sound-mix-levels">
              {intl.formatMessage({ id: "soundPreview.mixLevels" }, { seconds: mix.durationSeconds.toFixed(3), peak: mix.levels.peakDbfs, rms: mix.levels.rmsDbfs, lufs: formatLufs(mix.loudness.integratedLufs), clipped: mix.clippedSamples })}
            </span>
          </div>
        ) : null}
      </section>
      <section aria-label={intl.formatMessage({ id: "soundPreview.assets" })}>
        <h3 className="font-medium">{intl.formatMessage({ id: "soundPreview.assets" })}</h3>
        {project.assets.length === 0 ? <p className="text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.noAssets" })}</p> : null}
        <ul>
          {project.assets.map((asset) => <AssetRow key={asset.id} asset={asset} project={project} projectPath={path} readBytes={readBytes} />)}
        </ul>
      </section>
      <section aria-label={intl.formatMessage({ id: "soundPreview.jobs" })}>
        <h3 className="font-medium">{intl.formatMessage({ id: "soundPreview.jobs" })}</h3>
        {project.jobs.length === 0 ? <p className="text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.noJobs" })}</p> : null}
        <ul data-testid="sound-jobs">
          {project.jobs.map((job) => (
            <li key={job.id} className="py-0.5" data-testid={`sound-job-${job.id}`}>
              {job.id} - {job.state} - {job.route}
              {job.billing ? ` - ${intl.formatMessage({ id: "soundPreview.billing" }, { scope: job.billing.scope, estimate: job.billing.estimatedCostUsd, charged: job.billing.chargedCostUsd ?? intl.formatMessage({ id: "soundPreview.unknown" }) })}` : ""}
              {job.error ? ` - ${job.error}` : ""}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
