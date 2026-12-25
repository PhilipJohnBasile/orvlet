/**
 * Settings → Media → Video projects (specs/video-creation.md, "Desktop"): the timeline of a multi-shot
 * project folder in the active project, its sound cues, consented references with Revoke, the
 * explicit provider, history with Restore, and render, export and verify. The Local Host runs the
 * `orvlet video` command, which owns the project file; this tab shows what the command reports.
 */
import { useCallback, useEffect, useState } from "react";
import type { IVideoProjectService, VideoCommandResult, VideoProjectChange, VideoRenderJob } from "@orvlet/services";
import type { MediaWorkspaceRef } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { mediaErrorText } from "./MediaCreateTab.js";
import { PromptEnhanceControl } from "../model-library/PromptEnhanceControl.js";

interface ShotView { id: string; prompt: string; color: string; durationFrames: number; referenceIds: string[] }
interface CueView { id: string; shotId: string; offsetFrames: number; durationFrames: number; frequencyHz: number; gain: number; label: string }
interface ProjectView {
  title: string;
  head: string;
  fingerprint: string;
  draftVisibility: "private" | "shared";
  fps: number;
  width: number;
  height: number;
  provider: { id: string; usable: boolean; code?: string; message?: string };
  timeline: { totalFrames: number; totalSeconds: number; shots: { id: string; startFrame: number; endFrame: number }[]; cues: { id: string; startSeconds: number; endSeconds: number }[] };
  references: { id: string; label: string; kind: string; consent: string; providers: string[]; shared: boolean; remix: boolean }[];
  issues: { code: string; message: string }[];
  shots: ShotView[];
  audioCues: CueView[];
  providers: { id: string; label: string; status: string; notice?: string; generative: boolean }[];
  draft: { revisionId: string; providerId: string; sha256: string; frames: number; clips: number } | null;
}
interface HistoryView { head: string; revisions: { id: string; createdAt: string; operation: string; summary: string; fingerprint: string }[] }

const POLL_MS = 1_000;

export function MediaVideoTab({ service, workspace }: { service: IVideoProjectService; workspace: MediaWorkspaceRef }) {
  const [projectDir, setProjectDir] = useState("video");
  const [opened, setOpened] = useState("video");
  const [view, setView] = useState<ProjectView | null>(null);
  const [missing, setMissing] = useState(false);
  const [history, setHistory] = useState<HistoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<VideoRenderJob | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; checks: { name: string; ok: boolean; detail: string }[] } | null>(null);
  // Forms
  const [title, setTitle] = useState("Untitled film");
  const [fps, setFps] = useState("24");
  const [size, setSize] = useState("512x320");
  const [shotColor, setShotColor] = useState("#336699");
  const [shotSeconds, setShotSeconds] = useState("1");
  const [shotPrompt, setShotPrompt] = useState("");
  const [shotRef, setShotRef] = useState("none");
  const [cueShot, setCueShot] = useState("");
  const [cueAt, setCueAt] = useState("0");
  const [cueSeconds, setCueSeconds] = useState("0.25");
  const [cueHz, setCueHz] = useState("660");
  const [refFile, setRefFile] = useState("");
  const [refLabel, setRefLabel] = useState("");
  const [refLicense, setRefLicense] = useState("");
  const [refKind, setRefKind] = useState<"likeness" | "object" | "style">("likeness");
  const [refProviders, setRefProviders] = useState<string[]>([]);
  const [refShared, setRefShared] = useState(false);
  const [refRemix, setRefRemix] = useState(false);
  const [exportPath, setExportPath] = useState("video/export.mp4");
  const [exportHdr, setExportHdr] = useState<"sdr" | "exr" | "hlg">("sdr");
  const [hdrSummary, setHdrSummary] = useState<{ format: string; frames: number; peakRssBytes: number; peakChildRssBytes: number; wholeClipBytes: number } | null>(null);
  const target = { workspace, projectDir: opened };

  const reload = useCallback(async () => {
    try {
      const shown = await service.show({ workspace, projectDir: opened });
      if (shown.ok) {
        setView(shown.data as ProjectView);
        setMissing(false);
        const listed = await service.history({ workspace, projectDir: opened });
        setHistory(listed.ok ? (listed.data as HistoryView) : null);
      } else {
        setView(null);
        setHistory(null);
        setMissing(/video-project\.json/u.test(shown.message));
        if (!/video-project\.json/u.test(shown.message)) setError(shown.message);
      }
    } catch (loadError) {
      setError(mediaErrorText(loadError));
    }
  }, [service, workspace, opened]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const running = job?.state === "running";
  useEffect(() => {
    if (!running || !job) return;
    const timer = setInterval(() => {
      service.renderStatus({ workspace, projectDir: opened, jobId: job.jobId }).then((next) => {
        if (!next) return;
        setJob(next);
        if (next.state !== "running") void reload();
      }, (pollError: unknown) => setError(mediaErrorText(pollError)));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, job, service, workspace, opened, reload]);

  const apply = async (change: VideoProjectChange) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result: VideoCommandResult = await service.change({ ...target, change });
      if (result.ok) setNotice(result.message);
      else setError(`${result.code}: ${result.message}`);
      await reload();
    } catch (changeError) {
      setError(mediaErrorText(changeError));
    } finally {
      setBusy(false);
    }
  };

  const render = async () => {
    setError(null);
    setVerify(null);
    try {
      setJob(await service.startRender(target));
    } catch (renderError) {
      setError(mediaErrorText(renderError));
    }
  };

  const total = view?.timeline.totalFrames || 1;
  return (
    <div className="space-y-4" data-testid="media-video">
      <SettingsGroupCard>
        <SettingsRow
          label="Project folder"
          description="A folder inside this project that holds video-project.json, its references and renders."
          controlLayout="stacked"
          control={
            <div className="flex flex-wrap gap-2">
              <Input aria-label="Project folder" data-testid="video-project-dir" value={projectDir} onChange={(event) => setProjectDir(event.target.value)} className="min-w-70" />
              <Button variant="outline" data-testid="video-open" onClick={() => { setOpened(projectDir.trim()); setJob(null); setVerify(null); }}>Open</Button>
            </div>
          }
        />
        {error ? <div role="alert" className="border-t border-border px-4 py-2 text-ui-base text-destructive" data-testid="video-error">{error}</div> : null}
        {notice ? <div className="border-t border-border px-4 py-2 text-ui-sm text-foreground-subtle" data-testid="video-notice">{notice}</div> : null}
      </SettingsGroupCard>

      {missing ? (
        <SettingsGroupCard>
          <SettingsRow
            label="New video project"
            description="Frame rate 24, 25, 30, 48, 50 or 60; size WIDTHxHEIGHT with even sides. The provider is chosen below, never automatically."
            controlLayout="stacked"
            control={
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Title" data-testid="video-title" value={title} onChange={(event) => setTitle(event.target.value)} className="min-w-60" />
                <Input aria-label="Frame rate" value={fps} onChange={(event) => setFps(event.target.value)} className="w-20" />
                <Input aria-label="Size" value={size} onChange={(event) => setSize(event.target.value)} className="w-28" />
                <Button data-testid="video-create" disabled={busy} onClick={() => void apply({ kind: "init", title, fps: Number(fps), size })}>Create</Button>
              </div>
            }
          />
        </SettingsGroupCard>
      ) : null}

      {view ? (
        <>
          <SettingsGroupCard>
            <div className="px-4 py-3" data-testid="video-summary">
              <div className="text-ui-base font-medium text-foreground">{view.title}</div>
              <div className="text-ui-sm text-foreground-subtle">
                {view.width}×{view.height} · {view.fps} fps · {view.timeline.totalFrames} frames = {view.timeline.totalSeconds.toFixed(3)} s · revision {view.head}
              </div>
            </div>
            <div className="border-t border-border px-4 py-3" data-testid="video-timeline" aria-label="Timeline">
              <div className="flex h-10 w-full overflow-hidden rounded-md border border-border">
                {view.shots.map((shot, index) => (
                  <div
                    key={shot.id}
                    data-testid="video-timeline-shot"
                    title={`${shot.id}: ${shot.prompt || "(no prompt)"}`}
                    className="flex items-center overflow-hidden border-r border-border px-1 text-ui-xs text-foreground"
                    style={{ width: `${(shot.durationFrames / total) * 100}%`, backgroundColor: shot.color }}
                  >
                    <span className="truncate rounded bg-background/80 px-1">{index + 1}</span>
                  </div>
                ))}
              </div>
              <div className="relative mt-1 h-3 w-full">
                {view.timeline.cues.map((cue) => (
                  <div
                    key={cue.id}
                    data-testid="video-timeline-cue"
                    className="absolute h-3 rounded-sm bg-brand"
                    style={{ left: `${(cue.startSeconds / view.timeline.totalSeconds) * 100}%`, width: `${Math.max(0.5, ((cue.endSeconds - cue.startSeconds) / view.timeline.totalSeconds) * 100)}%` }}
                  />
                ))}
              </div>
            </div>
            <SettingsRow
              label="Provider"
              description={view.provider.usable ? `${view.providers.find((p) => p.id === view.provider.id)?.label ?? view.provider.id}` : `${view.provider.code ?? "unavailable"}: ${view.provider.message ?? ""}`}
              controlLayout="wide"
              control={
                <Select value={view.provider.id} onValueChange={(value) => void apply({ kind: "provider", providerId: value })}>
                  <SelectTrigger aria-label="Video provider" data-testid="video-provider-select" className="min-w-70"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {view.providers.map((provider) => (
                      <SelectItem key={provider.id} value={provider.id} disabled={provider.status !== "available"}>
                        {provider.label}{provider.status === "available" ? "" : ` (${provider.status}${provider.notice ? `: ${provider.notice}` : ""})`}
                      </SelectItem>
                    ))}
                    {view.providers.some((provider) => provider.id === view.provider.id) ? null : (
                      <SelectItem value={view.provider.id} disabled>{`${view.provider.id} (not available)`}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              }
            />
            <SettingsRow
              label="Draft visibility"
              description="Shared drafts need every used reference to allow them."
              control={
                <Select value={view.draftVisibility} onValueChange={(value) => void apply({ kind: "visibility", visibility: value as "private" | "shared" })}>
                  <SelectTrigger aria-label="Draft visibility" data-testid="video-visibility"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="private">Private</SelectItem>
                    <SelectItem value="shared">Shared</SelectItem>
                  </SelectContent>
                </Select>
              }
            />
            {view.issues.length > 0 ? (
              <div className="border-t border-border px-4 py-2" data-testid="video-issues">
                {view.issues.map((issue) => (
                  <div key={`${issue.code}-${issue.message}`} className="text-ui-sm text-foreground">{issue.code}: {issue.message}</div>
                ))}
              </div>
            ) : null}
          </SettingsGroupCard>

          <SettingsGroupCard>
            <div className="px-4 py-3 text-ui-base font-medium text-foreground">Shots</div>
            {view.shots.map((shot, index) => (
              <div key={shot.id} className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="video-shot" data-shot-id={shot.id}>
                <span className="inline-block size-3 rounded-sm border border-border" style={{ backgroundColor: shot.color }} />
                <span className="text-ui-sm text-foreground">{index + 1}. {(shot.durationFrames / view.fps).toFixed(3)} s</span>
                <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">{shot.prompt || "(no prompt)"}</span>
                {shot.referenceIds.length ? <span className="text-ui-xs text-foreground-subtle">refs {shot.referenceIds.join(", ")}</span> : null}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void apply({ kind: "shot-remove", id: shot.id })}>Remove</Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
              <Input aria-label="Shot colour" value={shotColor} onChange={(event) => setShotColor(event.target.value)} className="w-24" />
              <Input aria-label="Shot seconds" data-testid="video-shot-seconds" value={shotSeconds} onChange={(event) => setShotSeconds(event.target.value)} className="w-20" />
              <Input aria-label="Shot prompt" data-testid="video-shot-prompt" value={shotPrompt} onChange={(event) => setShotPrompt(event.target.value)} className="min-w-70 flex-1" placeholder="What happens in this shot" />
              <Select value={shotRef} onValueChange={setShotRef}>
                <SelectTrigger aria-label="Shot reference" className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No reference</SelectItem>
                  {view.references.filter((ref) => ref.consent === "granted").map((ref) => (
                    <SelectItem key={ref.id} value={ref.id}>{ref.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button data-testid="video-shot-add" disabled={busy} onClick={() => void apply({ kind: "shot-add", color: shotColor, seconds: Number(shotSeconds), prompt: shotPrompt, ...(shotRef !== "none" ? { references: [shotRef] } : {}) })}>Add shot</Button>
            </div>
            <div className="border-t border-border px-4 py-3">
              <PromptEnhanceControl kind="video" prompt={shotPrompt} onUse={setShotPrompt} disabled={busy} testId="video-shot-enhance" />
            </div>
          </SettingsGroupCard>

          <SettingsGroupCard>
            <div className="px-4 py-3 text-ui-base font-medium text-foreground">Sound cues</div>
            {view.audioCues.map((cue) => (
              <div key={cue.id} className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="video-cue">
                <span className="text-ui-sm text-foreground">{cue.label || cue.id}</span>
                <span className="text-ui-xs text-foreground-subtle">shot {cue.shotId} · {cue.frequencyHz} Hz · {(cue.durationFrames / view.fps).toFixed(3)} s</span>
                <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => void apply({ kind: "cue-remove", id: cue.id })}>Remove</Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
              <Select value={cueShot || view.shots[0]?.id || ""} onValueChange={setCueShot}>
                <SelectTrigger aria-label="Cue shot" className="w-40"><SelectValue placeholder="Shot" /></SelectTrigger>
                <SelectContent>
                  {view.shots.map((shot, index) => <SelectItem key={shot.id} value={shot.id}>{`Shot ${index + 1}`}</SelectItem>)}
                </SelectContent>
              </Select>
              <Input aria-label="Cue start in seconds" value={cueAt} onChange={(event) => setCueAt(event.target.value)} className="w-20" />
              <Input aria-label="Cue seconds" value={cueSeconds} onChange={(event) => setCueSeconds(event.target.value)} className="w-20" />
              <Input aria-label="Cue pitch in hertz" value={cueHz} onChange={(event) => setCueHz(event.target.value)} className="w-20" />
              <Button data-testid="video-cue-add" disabled={busy || view.shots.length === 0} onClick={() => void apply({ kind: "cue-add", shotId: cueShot || view.shots[0]!.id, at: Number(cueAt), seconds: Number(cueSeconds), hz: Number(cueHz), label: "cue" })}>Add cue</Button>
            </div>
          </SettingsGroupCard>

          <SettingsGroupCard>
            <div className="px-4 py-3 text-ui-base font-medium text-foreground">References and consent</div>
            {view.references.map((ref) => (
              <div key={ref.id} className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="video-reference" data-consent={ref.consent}>
                <span className="text-ui-sm text-foreground">{ref.label}</span>
                <span className="text-ui-xs text-foreground-subtle">{ref.kind} · consent {ref.consent} for {ref.providers.join(", ")}{ref.shared ? " · shared drafts" : ""}{ref.remix ? " · remix" : ""}</span>
                {ref.consent === "granted" ? (
                  <Button size="sm" variant="outline" className="ml-auto" data-testid="video-reference-revoke" disabled={busy} onClick={() => void apply({ kind: "reference-revoke", id: ref.id })}>Revoke consent</Button>
                ) : null}
              </div>
            ))}
            <div className="space-y-2 border-t border-border px-4 py-3">
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Reference file" data-testid="video-ref-file" value={refFile} onChange={(event) => setRefFile(event.target.value)} className="min-w-60" placeholder="art/face.png" />
                <Input aria-label="Reference label" data-testid="video-ref-label" value={refLabel} onChange={(event) => setRefLabel(event.target.value)} className="w-40" placeholder="Label" />
                <Input aria-label="Reference licence" data-testid="video-ref-license" value={refLicense} onChange={(event) => setRefLicense(event.target.value)} className="min-w-60" placeholder="Licence or permission" />
                <Select value={refKind} onValueChange={(value) => setRefKind(value as typeof refKind)}>
                  <SelectTrigger aria-label="Reference kind" className="w-32"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="likeness">Likeness</SelectItem>
                    <SelectItem value="object">Object</SelectItem>
                    <SelectItem value="style">Style</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-ui-sm text-foreground">
                <span className="text-foreground-subtle">Consent for:</span>
                {view.providers.map((provider) => (
                  <label key={provider.id} className="flex items-center gap-1">
                    <Checkbox
                      aria-label={`Consent for ${provider.label}`}
                      data-testid={`video-ref-provider-${provider.id}`}
                      checked={refProviders.includes(provider.id)}
                      onCheckedChange={(value) => setRefProviders((current) => (value === true ? [...current, provider.id] : current.filter((entry) => entry !== provider.id)))}
                    />
                    {provider.label}
                  </label>
                ))}
                <label className="flex items-center gap-1"><Checkbox aria-label="Allow shared drafts" checked={refShared} onCheckedChange={(value) => setRefShared(value === true)} />Shared drafts</label>
                <label className="flex items-center gap-1"><Checkbox aria-label="Allow remix" checked={refRemix} onCheckedChange={(value) => setRefRemix(value === true)} />Remix</label>
              </div>
              <Button data-testid="video-ref-add" disabled={busy || !refFile.trim() || !refLabel.trim() || !refLicense.trim() || refProviders.length === 0} onClick={() => void apply({ kind: "reference-add", file: refFile.trim(), label: refLabel.trim(), license: refLicense.trim(), providers: refProviders, referenceKind: refKind, allowShared: refShared, allowRemix: refRemix })}>
                Add reference with this consent
              </Button>
            </div>
          </SettingsGroupCard>

          <SettingsGroupCard>
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              <Button data-testid="video-render" disabled={running || busy} onClick={() => void render()}>Render draft</Button>
              {running && job ? <Button variant="outline" data-testid="video-render-cancel" onClick={() => void service.cancelRender({ ...target, jobId: job.jobId }).then((next) => next && setJob(next))}>Cancel</Button> : null}
              <Input aria-label="Export file" data-testid="video-export-path" value={exportPath} onChange={(event) => setExportPath(event.target.value)} className="min-w-60" />
              <Select value={exportHdr} onValueChange={(value) => { setExportHdr(value as "sdr" | "exr" | "hlg"); setExportPath(value === "exr" ? "video/export-exr" : value === "hlg" ? "video/export-hlg.mp4" : "video/export.mp4"); }}>
                <SelectTrigger aria-label="Export format" data-testid="video-export-format" className="min-w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="sdr">MP4 (SDR)</SelectItem>
                  <SelectItem value="hlg">HDR HLG (MP4)</SelectItem>
                  <SelectItem value="exr">HDR EXR frames</SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                data-testid="video-export"
                disabled={busy || running}
                onClick={() => {
                  setHdrSummary(null);
                  void service.exportDraft({ ...target, out: exportPath.trim(), ...(exportHdr !== "sdr" ? { hdr: exportHdr } : {}) }).then(
                    (result) => {
                      if (!result.ok) return setError(`${result.code}: ${result.message}`);
                      const summary = (result.data as { hdr?: typeof hdrSummary } | undefined)?.hdr;
                      if (summary) setHdrSummary(summary);
                      setNotice(summary ? `Exported ${summary.frames} frames as ${summary.format.toUpperCase()}.` : result.message);
                    },
                    (exportError: unknown) => setError(mediaErrorText(exportError)),
                  );
                }}
              >
                Export
              </Button>
              <Button variant="outline" data-testid="video-verify" disabled={busy || running} onClick={() => void service.verify(target).then((result) => (result.ok ? setVerify(result.data as typeof verify) : setError(`${result.code}: ${result.message}`)), (verifyError: unknown) => setError(mediaErrorText(verifyError)))}>Verify</Button>
            </div>
            {job ? (
              <div className="border-t border-border px-4 py-2" data-testid="video-render-job" data-job-state={job.state}>
                <div className="text-ui-sm text-foreground">{job.state === "running" ? "Rendering…" : job.state === "succeeded" ? "Draft rendered" : job.state === "canceled" ? "Canceled; nothing was kept" : `Failed: ${job.code}: ${job.message}`}</div>
                {job.progress.slice(-4).map((line) => <div key={line} className="text-ui-xs text-foreground-subtle">{line}</div>)}
              </div>
            ) : null}
            {hdrSummary ? (
              <div className="border-t border-border px-4 py-2 text-ui-sm" data-testid="video-hdr-summary" data-peak-rss-bytes={hdrSummary.peakRssBytes}>
                HDR export: {hdrSummary.frames} frames streamed. Peak memory {(hdrSummary.peakRssBytes / 1048576).toFixed(0)} MiB (encoder {(hdrSummary.peakChildRssBytes / 1048576).toFixed(0)} MiB); holding the whole clip would need {(hdrSummary.wholeClipBytes / 1048576).toFixed(0)} MiB.
              </div>
            ) : null}
            {view.draft ? <div className="border-t border-border px-4 py-2 text-ui-xs text-foreground-subtle" data-testid="video-draft">Draft of {view.draft.revisionId} with {view.draft.providerId}: {view.draft.frames} frames{view.draft.clips ? `, ${view.draft.clips} generated clips` : ""}</div> : null}
            {verify ? (
              <div className="border-t border-border px-4 py-2" data-testid="video-verify-report" data-ok={verify.ok}>
                {verify.checks.map((check) => <div key={check.name} className="text-ui-xs text-foreground">{check.ok ? "✓" : "✗"} {check.name}: {check.detail}</div>)}
              </div>
            ) : null}
          </SettingsGroupCard>

          {history ? (
            <SettingsGroupCard>
              <div className="px-4 py-3 text-ui-base font-medium text-foreground">History</div>
              {history.revisions.slice().reverse().map((revision) => (
                <div key={revision.id} className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="video-revision">
                  <span className="font-mono text-ui-xs text-foreground">{revision.id}{revision.id === history.head ? " (head)" : ""}</span>
                  <span className="min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle">{revision.operation} · {revision.summary}</span>
                  {revision.id !== history.head ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void apply({ kind: "restore", revisionId: revision.id })}>Restore</Button> : null}
                </div>
              ))}
            </SettingsGroupCard>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
