// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Dubbing in the audio studio (specs/audio-studio.md, "Dubbing"; row 1569): a consented source,
// speakers mapped to voices, timed segments from diarization or by hand, a separated background
// stem, and a render whose lines an independent recognizer checks. Only controls the selected voice
// route supports are offered; there is no lip-sync control.
import { useCallback, useEffect, useState } from "react";
import type { AudioStudioRoutesResponse, DiarizationStatusView, DubDetail } from "@orvlet/shared/audio-studio";
import type { DubbingProject } from "@orvlet/shared/dubbing-project";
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
import { usePlatform } from "@/hooks/usePlatform.js";
import { fieldClass } from "./MovieControls.js";
import { studioJobId, type AudioStudioCalls } from "./useAudioStudio.js";

type Dubs = { kind: "dubs"; dubs: Array<{ id: string; title: string; rev: number; segments: number }> };

export function AudioStudioDubs({ studio, routesVersion }: { studio: AudioStudioCalls; routesVersion: AudioStudioRoutesResponse | null }) {
  const platform = usePlatform();
  const [dubs, setDubs] = useState<Dubs["dubs"]>([]);
  const [dubId, setDubId] = useState("");
  const [detail, setDetail] = useState<DubDetail | null>(null);
  const [draft, setDraft] = useState<DubbingProject | null>(null);
  const [form, setForm] = useState({ title: "Untitled dub", rights: "", language: "en" });
  const [diarization, setDiarization] = useState<DiarizationStatusView | null>(null);
  const [checkIntelligibility, setCheckIntelligibility] = useState(true);

  const refresh = useCallback(async () => {
    const listed = await studio.call<Dubs>({ kind: "listDubs" }, { quiet: true });
    if (!listed) return;
    setDubs(listed.dubs);
    setDubId((current) => (listed.dubs.some((entry) => entry.id === current) ? current : listed.dubs[0]?.id ?? ""));
  }, [studio.call]);
  useEffect(() => {
    void refresh();
    void studio.call<DiarizationStatusView>({ kind: "diarizationStatus" }, { quiet: true }).then((status) => status && setDiarization(status));
  }, [refresh, studio.call]);
  useEffect(() => {
    if (!dubId) {
      setDetail(null);
      return;
    }
    let active = true;
    void studio.call<DubDetail>({ kind: "readDub", dubId }).then((read) => active && read && setDetail(read));
    return () => {
      active = false;
    };
  }, [dubId, studio.call, routesVersion]);
  useEffect(() => {
    setDraft(detail ? structuredClone(detail.project) : null);
  }, [detail]);

  const show = (next: DubDetail | null) => {
    if (next) setDetail(next);
    return next;
  };
  const create = async () => {
    const sourcePath = await platform.selectFile();
    if (!sourcePath) return;
    const created = show(await studio.call<DubDetail>({ kind: "createDub", title: form.title, sourcePath, rightsStatement: form.rights.trim(), targetLanguage: form.language.trim() }));
    if (!created) return;
    await refresh();
    setDubId(created.dub.id);
  };
  const save = async () => {
    if (!detail || !draft) return;
    show(await studio.call<DubDetail>({ kind: "editDub", dubId: detail.dub.id, expectedRev: detail.dub.rev, project: draft }));
  };
  const patchSegment = (index: number, change: Partial<DubbingProject["segments"][number]>) =>
    setDraft((current) => (current ? { ...current, segments: current.segments.map((segment, i) => (i === index ? { ...segment, ...change } : segment)) } : current));
  const patchSpeaker = (index: number, change: Partial<DubbingProject["speakers"][number]>) =>
    setDraft((current) => (current ? { ...current, speakers: current.speakers.map((speaker, i) => (i === index ? ({ ...speaker, ...change } as typeof speaker) : speaker)) } : current));
  const dirty = detail && draft ? JSON.stringify(detail.project) !== JSON.stringify(draft) : false;
  const melRoute = detail?.routes.find((entry) => entry.id === "mlx-mel-roformer");
  const asrRoute = detail?.routes.find((entry) => entry.id === "engine-whisper-asr");
  const render = detail?.lastRender;

  return (
    <div className="space-y-1" data-testid="audio-dubs">
      <div className="flex flex-wrap items-center gap-1">
        <Select value={toSelectValue(dubId)} onValueChange={(value) => setDubId(fromSelectValue(value))}>
          <SelectTrigger aria-label="Dub" data-testid="dub-select" className="justify-between">
            <SelectValue placeholder="No dubs" />
          </SelectTrigger>
          <SelectContent>
            {dubs.length === 0 ? <SelectItem value={toSelectValue("")}>No dubs</SelectItem> : null}
            {dubs.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {`${entry.title} (${entry.segments} segments)`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <input aria-label="Dub title" className={`${fieldClass} w-36`} value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} data-testid="dub-new-title" />
        <input aria-label="Rights statement" placeholder="Why you may adapt this recording (required)" className={`${fieldClass} w-72`} value={form.rights} onChange={(event) => setForm({ ...form, rights: event.target.value })} data-testid="dub-new-rights" />
        <input aria-label="Target language" className={`${fieldClass} w-12`} value={form.language} onChange={(event) => setForm({ ...form, language: event.target.value })} data-testid="dub-new-language" />
        <Button size="xs" variant="outline" disabled={studio.busy || form.rights.trim().length < 8} onClick={() => void create()} data-testid="dub-create">
          New dub from WAV…
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1 text-ui-xs" data-testid="dub-diarization-status" data-state={diarization?.state ?? "unknown"}>
        <span className="text-foreground-subtle">Speaker diarization model: {diarization ? `${diarization.state}${diarization.detail ? ` · ${diarization.detail}` : ""}` : "unknown"}</span>
        {diarization && diarization.state !== "installed" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={studio.busy || diarization.state === "downloading"}
            data-testid="dub-diarization-install"
            onClick={() => void studio.call<DiarizationStatusView>({ kind: "installDiarization" }).then((status) => status && setDiarization(status))}
          >
            Download diarization model
          </Button>
        ) : null}
        <Button size="xs" variant="outline" disabled={studio.busy} data-testid="dub-diarization-refresh" onClick={() => void studio.call<DiarizationStatusView>({ kind: "diarizationStatus" }).then((status) => status && setDiarization(status))}>
          Refresh
        </Button>
      </div>
      {detail && draft ? (
        <>
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-foreground-subtle" data-testid="dub-source">
              Source {detail.project.source.fileName}, {(detail.project.source.durationMs / 1000).toFixed(2)} s, {detail.project.source.sampleRate} Hz
            </span>
            <Button size="xs" variant="outline" disabled={studio.busy || diarization?.state !== "installed"} data-testid="dub-diarize" onClick={() => void studio.call<DubDetail>({ kind: "diarizeDub", dubId: detail.dub.id, jobId: studioJobId() }).then(show)}>
              Diarize and transcribe
            </Button>
            <Button size="xs" variant="outline" disabled={studio.busy || !melRoute?.available} title={melRoute?.reason} data-testid="dub-separate" onClick={() => void studio.call<DubDetail>({ kind: "separateDubBackground", dubId: detail.dub.id, jobId: studioJobId() }).then(show)}>
              Separate background
            </Button>
          </div>
          {detail.diarization ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="dub-diarization">
              Diarized: {detail.diarization.speakers} speakers, {detail.diarization.segments} segments ({detail.diarization.model})
            </p>
          ) : null}
          {detail.background ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="dub-background">
              Background stem: {detail.background.route}, sha256 {detail.background.sha256.slice(0, 12)} (a model estimate of the music and effects)
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-foreground-subtle">Background</span>
            <Select
              value={toSelectValue(draft.background.mode)}
              onValueChange={(value) => setDraft({ ...draft, background: { ...draft.background, mode: fromSelectValue(value) as "duck" } })}
            >
              <SelectTrigger aria-label="Background mode" data-testid="dub-background-mode" className="justify-between">
                <SelectValue placeholder="Select a background mode" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="stem" disabled={!detail.dub.stemFile}>
                  Separated stem
                </SelectItem>
                <SelectItem value="duck">Original, ducked under speech</SelectItem>
                <SelectItem value="mute">Muted</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-0.5" data-testid="dub-speakers">
            {draft.speakers.map((speaker, index) => (
              <div key={speaker.id} className="flex flex-wrap items-center gap-1 text-ui-xs" data-testid="dub-speaker" data-speaker-id={speaker.id}>
                <input aria-label="Speaker label" className={`${fieldClass} w-24`} value={speaker.label} onChange={(event) => patchSpeaker(index, { label: event.target.value })} data-testid="dub-speaker-label" />
                <Select
                  value={toSelectValue(speaker.voice.kind === "cloned" ? "" : speaker.voice.voiceId)}
                  onValueChange={(value) => patchSpeaker(index, { voice: { kind: "system", voiceId: fromSelectValue(value) } })}
                >
                  <SelectTrigger aria-label="Voice" data-testid="dub-speaker-voice" className="justify-between">
                    <SelectValue placeholder="Select a voice" />
                  </SelectTrigger>
                  <SelectContent>
                    {speaker.voice.kind !== "cloned" && !detail.voices.some((voice) => voice.id === (speaker.voice as { voiceId: string }).voiceId) ? (
                      <SelectItem value={speaker.voice.voiceId}>{speaker.voice.voiceId}</SelectItem>
                    ) : null}
                    {detail.voices.map((voice) => (
                      <SelectItem key={voice.id} value={voice.id}>
                        {`${voice.name} (${voice.language ?? ""})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-foreground-subtle">system voice: speed and pitch only (no emotion, no cloning)</span>
              </div>
            ))}
          </div>
          <div className="space-y-0.5" data-testid="dub-segments">
            {draft.segments.map((segment, index) => (
              <div key={segment.id} className="flex flex-wrap items-center gap-1 text-ui-xs" data-testid="dub-segment" data-segment-id={segment.id}>
                <span className="w-10">{segment.id}</span>
                <Select value={toSelectValue(segment.speakerId)} onValueChange={(value) => patchSegment(index, { speakerId: fromSelectValue(value) })}>
                  <SelectTrigger aria-label="Segment speaker" data-testid="dub-segment-speaker" className="justify-between">
                    <SelectValue placeholder="Select a speaker" />
                  </SelectTrigger>
                  <SelectContent>
                    {draft.speakers.map((speaker) => (
                      <SelectItem key={speaker.id} value={speaker.id}>
                        {speaker.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <input aria-label="Start ms" type="number" className={`${fieldClass} w-16`} value={segment.startMs} onChange={(event) => patchSegment(index, { startMs: Number(event.target.value) })} data-testid="dub-segment-start" />
                <input aria-label="End ms" type="number" className={`${fieldClass} w-16`} value={segment.endMs} onChange={(event) => patchSegment(index, { endMs: Number(event.target.value) })} data-testid="dub-segment-end" />
                {segment.sourceText ? <span className="text-foreground-subtle" data-testid="dub-segment-source">“{segment.sourceText}”</span> : null}
                <input aria-label="Dubbed line" className={`${fieldClass} w-64`} value={segment.text} onChange={(event) => patchSegment(index, { text: event.target.value })} data-testid="dub-segment-text" />
                <input aria-label="Speed" type="number" step="0.05" className={`${fieldClass} w-14`} value={segment.speed ?? 1} onChange={(event) => patchSegment(index, { speed: Number(event.target.value) })} data-testid="dub-segment-speed" />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Button size="xs" variant="outline" disabled={studio.busy || !dirty} onClick={() => void save()} data-testid="dub-save">
              Save project
            </Button>
            <label className="flex items-center gap-0.5 text-ui-xs">
              <input type="checkbox" checked={checkIntelligibility} disabled={!asrRoute?.available} onChange={(event) => setCheckIntelligibility(event.target.checked)} data-testid="dub-check-asr" />
              Check each line with {asrRoute?.available ? "Whisper" : "a recognizer (configure the Whisper folder)"}
            </label>
            <Button
              size="xs"
              variant="outline"
              disabled={studio.busy || dirty || detail.issues.length > 0}
              data-testid="dub-render"
              onClick={() => void studio.call<DubDetail>({ kind: "renderDub", dubId: detail.dub.id, checkIntelligibility: checkIntelligibility && Boolean(asrRoute?.available), jobId: studioJobId() }).then(show)}
            >
              Render dub
            </Button>
          </div>
          {detail.issues.length > 0 ? (
            <ul className="text-ui-xs" data-testid="dub-issues">
              {detail.issues.map((issue, index) => (
                <li key={`${issue.code}-${index}`}>{issue.message}</li>
              ))}
            </ul>
          ) : null}
          {render ? (
            <div className="space-y-0.5 rounded border border-border p-1 text-ui-xs" data-testid="dub-render-report">
              <div>
                Rendered {render.rendered.length} segments ({render.synthesisCalls} synthesis calls, {render.reusedSegmentIds.length} reused) · background {render.mix.mode}
              </div>
              {render.rendered.map((entry) => (
                <div key={entry.segmentId} data-testid="dub-render-segment" data-fit={entry.fit}>
                  {entry.segmentId} {entry.fit} {(entry.actualStartMs / 1000).toFixed(2)}–{(entry.actualEndMs / 1000).toFixed(2)} s (slot {(entry.slotStartMs / 1000).toFixed(2)}–{(entry.slotEndMs / 1000).toFixed(2)} s, speed {entry.speed.toFixed(2)})
                </div>
              ))}
              {render.intelligibility ? (
                <div data-testid="dub-intelligibility" data-mean-wer={render.intelligibility.meanWordErrorRate}>
                  Recognizer check (mean word error rate {render.intelligibility.meanWordErrorRate.toFixed(2)}, pass at {render.intelligibility.threshold}):
                  {render.intelligibility.segments.map((entry) => (
                    <div key={entry.id} data-testid="dub-intelligibility-segment" data-passed={entry.passed ? "yes" : "no"}>
                      {entry.id} {entry.passed ? "passed" : "failed"} ({entry.wordErrorRate.toFixed(2)}): heard “{entry.heard}”
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="text-foreground-subtle" data-testid="dub-render-files">
                {render.files.join(", ")} · no lip synchronization
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
