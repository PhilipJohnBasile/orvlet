// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Timed source and translated captions in the audio studio (specs/timed-translated-captions.md,
// "In the app"; row 1492): pick a WAV or a video, the languages and the translation model; the Host
// transcribes with this Mac's Orvlet Engine and the Whisper folder, translates line by line and
// writes SRT/WebVTT. The display is always what was read back from disk: both tracks side by side,
// each line's latency, and why a line is not translated (including an unsupported language).
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AudioStudioRoutesResponse, CaptionsDetail, CaptionsSummary } from "@orvlet/shared/audio-studio";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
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
import { useConfiguredModelOptions } from "@/hooks/useConfiguredModelOptions.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { buildCaptionDisplay, formatCaptionTime } from "./audioStudioCaptionsModel.js";
import { fieldClass } from "./MovieControls.js";
import { studioJobId, type AudioStudioCalls } from "./useAudioStudio.js";

export function AudioStudioCaptions({ tab, studio, routesVersion }: { tab: ArtifactSidePaneTab; studio: AudioStudioCalls; routesVersion: AudioStudioRoutesResponse | null }) {
  const platform = usePlatform();
  const { options: models } = useConfiguredModelOptions(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const [list, setList] = useState<CaptionsSummary[]>([]);
  const [captionsId, setCaptionsId] = useState("");
  const [detail, setDetail] = useState<CaptionsDetail | null>(null);
  const [form, setForm] = useState({ title: "Captions", sourceLanguage: "en", targetLanguage: "es", changeFrom: "", changeLanguage: "", glossary: "", model: "" });
  const whisper = routesVersion?.config.models.whisper;

  const refresh = useCallback(async () => {
    const listed = await studio.call<{ kind: "captions"; captions: CaptionsSummary[] }>({ kind: "listCaptions" }, { quiet: true });
    if (!listed) return;
    setList(listed.captions);
    setCaptionsId((current) => (listed.captions.some((entry) => entry.id === current) ? current : listed.captions[0]?.id ?? ""));
  }, [studio.call]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!captionsId) {
      setDetail(null);
      return;
    }
    let active = true;
    void studio.call<CaptionsDetail>({ kind: "readCaptions", captionsId }).then((read) => active && read && setDetail(read));
    return () => {
      active = false;
    };
  }, [captionsId, studio.call]);
  const chosenModel = models.find((option) => option.id === form.model) ?? models[0];

  const produce = async () => {
    if (!chosenModel) return;
    const sourcePath = await platform.selectFile();
    if (!sourcePath) return;
    const changeFrom = Number.parseInt(form.changeFrom, 10);
    const glossary = form.glossary
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const produced = await studio.call<CaptionsDetail>({
      kind: "produceCaptions",
      title: form.title.trim() || "Captions",
      sourcePath,
      sourceLanguage: form.sourceLanguage.trim(),
      targetLanguage: form.targetLanguage.trim(),
      ...(Number.isInteger(changeFrom) && changeFrom >= 2 && form.changeLanguage.trim()
        ? { change: { fromCaption: changeFrom, targetLanguage: form.changeLanguage.trim() } }
        : {}),
      glossary,
      selection: chosenModel.selection,
      jobId: studioJobId(),
    });
    if (!produced) return;
    setDetail(produced);
    await refresh();
    setCaptionsId(produced.captions.id);
  };

  const field = (key: keyof typeof form, label: string, width = "w-20") => (
    <label className="flex items-center gap-1 text-ui-xs">
      <span>{label}</span>
      <input
        aria-label={label}
        data-testid={`captions-${key}`}
        className={`${fieldClass} ${width}`}
        value={form[key]}
        onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))}
      />
    </label>
  );

  return (
    <div className="space-y-1" data-testid="audio-captions">
      <div className="flex flex-wrap items-center gap-1">
        {field("title", "Title", "w-32")}
        {field("sourceLanguage", "Spoken language")}
        {field("targetLanguage", "Translate into")}
        {field("changeFrom", "Change at caption", "w-12")}
        {field("changeLanguage", "to")}
        {field("glossary", "Keep names", "w-40")}
        <label className="flex items-center gap-1 text-ui-xs">
          <span>Model</span>
          <Select value={toSelectValue(chosenModel?.id ?? "")} onValueChange={(value) => setForm((current) => ({ ...current, model: fromSelectValue(value) }))}>
            <SelectTrigger aria-label="Translation model" data-testid="captions-model" className="justify-between">
              <SelectValue placeholder="Select a model" />
            </SelectTrigger>
            <SelectContent>
              {models.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <Button size="xs" disabled={studio.busy || !chosenModel || !whisper} onClick={() => void produce()} data-testid="captions-produce">
          Choose media and make captions
        </Button>
      </div>
      {!whisper ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="captions-needs-whisper">
          Set the Whisper folder in Local routes; captions are transcribed with it by this Mac's Orvlet Engine.
        </p>
      ) : null}
      {models.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No model is configured to translate with.</p> : null}
      <p className="text-ui-xs text-foreground-subtle">
        A WAV is read as is; a video's audio is extracted first with ffmpeg or macOS afconvert. Caption text and timings only: no dubbing or listening review.
      </p>
      {list.length > 0 ? (
        <Select value={toSelectValue(captionsId)} onValueChange={(value) => setCaptionsId(fromSelectValue(value))}>
          <SelectTrigger aria-label="Captions" data-testid="captions-select" className="w-full justify-between">
            <SelectValue placeholder="Select captions" />
          </SelectTrigger>
          <SelectContent>
            {list.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {`${entry.title} · ${entry.sourceLanguage} → ${entry.targetLanguage} · ${entry.state}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      {detail ? <CaptionTracks detail={detail} /> : null}
    </div>
  );
}

function CaptionTracks({ detail }: { detail: CaptionsDetail }) {
  const display = useMemo(() => buildCaptionDisplay(detail), [detail]);
  return (
    <div className="space-y-1" data-testid="captions-detail" data-state={display.state}>
      <p className="text-ui-xs" role="status" data-testid="captions-banner" data-state={display.state}>
        <span className="font-medium">{display.state}</span> · {display.banner} Languages: {display.ranges || detail.captions.targetLanguage}.{" "}
        {display.latency
          ? `Translation latency: median ${display.latency.medianMs} ms, worst ${display.latency.worstMs} ms over ${display.latency.count} lines.`
          : "No line was translated, so there is no latency."}
      </p>
      <p className="text-ui-xs text-foreground-subtle" data-testid="captions-facts">
        {detail.captions.source.fileName} ({detail.captions.source.intake === "wav" ? "WAV" : `audio extracted with ${detail.captions.source.intake}`}),{" "}
        {formatCaptionTime(detail.captions.source.durationMs)} · model {detail.captions.model} · {display.drift}
      </p>
      <table className="w-full table-fixed text-ui-xs" data-testid="captions-table">
        <thead>
          <tr className="text-left text-foreground-subtle">
            <th className="w-8">#</th>
            <th className="w-36">Time</th>
            <th>{`Source (${detail.captions.sourceLanguage})`}</th>
            <th>Translation</th>
            <th className="w-20">Latency</th>
          </tr>
        </thead>
        <tbody>
          {display.rows.map((row) => (
            <tr key={row.id} className="align-top" data-testid="captions-row" data-segment={row.id} data-translated={row.translated ? "yes" : "no"}>
              <td>{row.index}</td>
              <td className="font-mono">
                {formatCaptionTime(row.startMs)}–{formatCaptionTime(row.endMs)}
              </td>
              <td data-testid="captions-source-text">{row.source}</td>
              <td data-testid="captions-translated-text">
                {row.rangeLanguage ? <span className="mr-1 rounded border border-border px-0.5 text-foreground-subtle">{row.rangeLanguage}</span> : null}
                {row.translated ? (
                  row.translated.text
                ) : (
                  <span className="text-foreground-subtle" data-testid="captions-issue" data-code={row.issue?.code}>
                    {row.issue?.code === "unsupported_language" ? "Unsupported language. " : "Not translated. "}
                    {row.issue?.message}
                  </span>
                )}
              </td>
              <td data-testid="captions-latency">{row.translated?.latencyMs !== null && row.translated ? `${row.translated.latencyMs} ms` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="text-ui-xs text-foreground-subtle" data-testid="captions-files">
        {[detail.files.sourceSrt, detail.files.sourceVtt, detail.files.translatedSrt, detail.files.translatedVtt].map((file) => (
          <li key={file} className="font-mono">
            {file}
          </li>
        ))}
      </ul>
    </div>
  );
}
