// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Audio projects in the audio studio (specs/audio-studio.md, "Audio projects"; row 1568): import a
// licensed WAV, add reversible cuts, fades, gain and silence, undo and redo, render, and separate a
// target stem with its exact residual (vocals, drums/bass/other, or a text description).
import { useCallback, useEffect, useState } from "react";
import type { AudioEditOperationInput, AudioProjectDetail, AudioStudioRoutesResponse } from "@orvlet/shared/audio-studio";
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

type Projects = { kind: "audioProjects"; projects: Array<{ id: string; name: string; sources: number }> };

export function AudioStudioEdits({ studio, routesVersion }: { studio: AudioStudioCalls; routesVersion: AudioStudioRoutesResponse | null }) {
  const platform = usePlatform();
  const [projects, setProjects] = useState<Projects["projects"]>([]);
  const [projectId, setProjectId] = useState("");
  const [detail, setDetail] = useState<AudioProjectDetail | null>(null);
  const [newName, setNewName] = useState("Untitled session");
  const [license, setLicense] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [operation, setOperation] = useState({ type: "cut", start: "0", end: "1", duration: "0.5", db: "-6", curve: "cosine" });
  const [bitDepth, setBitDepth] = useState<"16" | "24" | "32f">("16");
  const [clipPolicy, setClipPolicy] = useState<"error" | "clamp" | "normalize">("error");
  const [routeId, setRouteId] = useState("mlx-mel-roformer");
  const [stem, setStem] = useState("vocals");
  const [query, setQuery] = useState("");

  const refresh = useCallback(async () => {
    const listed = await studio.call<Projects>({ kind: "listAudio" }, { quiet: true });
    if (!listed) return;
    setProjects(listed.projects);
    setProjectId((current) => (listed.projects.some((entry) => entry.id === current) ? current : listed.projects[0]?.id ?? ""));
  }, [studio.call]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!projectId) {
      setDetail(null);
      return;
    }
    let active = true;
    void studio.call<AudioProjectDetail>({ kind: "readAudio", projectId }).then((read) => active && read && setDetail(read));
    return () => {
      active = false;
    };
  }, [projectId, studio.call, routesVersion]);
  useEffect(() => {
    setSourceId((current) => (detail?.sources.some((entry) => entry.id === current) ? current : detail?.sources[0]?.id ?? ""));
  }, [detail]);

  const show = (next: AudioProjectDetail | null) => {
    if (next) setDetail(next);
    return next;
  };
  const create = async () => {
    const created = show(await studio.call<AudioProjectDetail>({ kind: "createAudio", name: newName }));
    if (!created) return;
    await refresh();
    setProjectId(created.project.id);
  };
  const importFile = async () => {
    if (!detail) return;
    const filePath = await platform.selectFile();
    if (!filePath) return;
    show(await studio.call<AudioProjectDetail>({ kind: "importAudio", projectId: detail.project.id, filePath, licenseName: license.trim() }));
    void refresh();
  };
  const addEdit = () => {
    if (!detail || !sourceId) return;
    const type = operation.type as AudioEditOperationInput["type"];
    const op: AudioEditOperationInput =
      type === "fade-in" || type === "fade-out"
        ? { type, start: Number(operation.start), duration: Number(operation.duration), curve: operation.curve as "cosine" }
        : type === "gain"
          ? { type, start: Number(operation.start), end: Number(operation.end), db: Number(operation.db) }
          : { type, start: Number(operation.start), end: Number(operation.end) };
    void studio.call<AudioProjectDetail>({ kind: "editAudio", projectId: detail.project.id, sourceId, operation: op }).then(show);
  };
  const route = detail?.routes.find((entry) => entry.id === routeId);
  const source = detail?.sources.find((entry) => entry.id === sourceId);
  const separate = () => {
    if (!detail || !sourceId || !route) return;
    void studio
      .call<AudioProjectDetail>({
        kind: "separateAudio",
        projectId: detail.project.id,
        sourceId,
        routeId: routeId as "mlx-mel-roformer",
        ...(route.textGuided ? { query: query.trim() } : route.stems?.length ? { stem } : {}),
        jobId: studioJobId(),
      })
      .then(show);
  };
  const report = detail?.lastResult?.report as
    | { reconstruction?: { maxAbsError: number }; outputs?: Array<{ id: string; kind: string }>; elapsedMs?: number; limits?: string }
    | undefined;

  return (
    <div className="space-y-1" data-testid="audio-edits">
      <div className="flex flex-wrap items-center gap-1">
        <Select value={toSelectValue(projectId)} onValueChange={(value) => setProjectId(fromSelectValue(value))}>
          <SelectTrigger aria-label="Audio project" data-testid="audio-project-select" className="justify-between">
            <SelectValue placeholder="No audio projects" />
          </SelectTrigger>
          <SelectContent>
            {projects.length === 0 ? <SelectItem value={toSelectValue("")}>No audio projects</SelectItem> : null}
            {projects.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {`${entry.name} (${entry.sources} sources)`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input aria-label="New audio project name" className={`${fieldClass} w-40`} value={newName} onChange={(event) => setNewName(event.target.value)} data-testid="audio-project-new-name" />
        <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void create()} data-testid="audio-project-create">
          New audio project
        </Button>
      </div>
      {detail ? (
        <>
          <div className="flex flex-wrap items-center gap-1">
            <input aria-label="Licence of the file" placeholder="Licence of the file (required)" className={`${fieldClass} w-56`} value={license} onChange={(event) => setLicense(event.target.value)} data-testid="audio-import-license" />
            <Button size="xs" variant="outline" disabled={studio.busy || !license.trim()} onClick={() => void importFile()} data-testid="audio-import">
              Import WAV…
            </Button>
          </div>
          <ul className="space-y-0.5" data-testid="audio-sources">
            {detail.sources.map((entry) => (
              <li key={entry.id} className="text-ui-xs" data-testid="audio-source" data-source-id={entry.id} data-origin={entry.origin.kind}>
                <label className="flex flex-wrap items-center gap-1">
                  <input type="radio" name="audio-source" checked={entry.id === sourceId} onChange={() => setSourceId(entry.id)} />
                  <span className="font-medium">{entry.label}</span>
                  <span className="text-foreground-subtle">
                    {entry.durationSeconds.toFixed(3)} s · {entry.sampleRate} Hz × {entry.channels} · {entry.origin.kind}
                    {entry.origin.route ? ` · ${entry.origin.route}` : ""}
                    {entry.origin.synthetic ? " · synthetic estimate" : ""} · licence {entry.license} · sha256 {entry.sha256.slice(0, 12)}
                  </span>
                </label>
                {entry.origin.limits ? <div className="text-foreground-subtle">{entry.origin.limits}</div> : null}
              </li>
            ))}
          </ul>
          {source ? (
            <>
              <div className="space-y-0.5" data-testid="audio-edit-list">
                {source.edits.map((entry) => (
                  <div key={entry.id} className="text-ui-xs" data-testid="audio-edit" data-state={entry.state}>
                    {entry.id} {entry.summary} {entry.state === "undone" ? "(undone)" : ""}
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Select value={toSelectValue(operation.type)} onValueChange={(value) => setOperation({ ...operation, type: fromSelectValue(value) })}>
                  <SelectTrigger aria-label="Edit" data-testid="audio-edit-type" className="justify-between">
                    <SelectValue placeholder="Select an edit" />
                  </SelectTrigger>
                  <SelectContent>
                    {["cut", "silence", "fade-in", "fade-out", "gain"].map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {kind}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <input aria-label="Start seconds" type="number" className={`${fieldClass} w-16`} value={operation.start} onChange={(event) => setOperation({ ...operation, start: event.target.value })} data-testid="audio-edit-start" />
                {operation.type === "fade-in" || operation.type === "fade-out" ? (
                  <input aria-label="Fade seconds" type="number" className={`${fieldClass} w-16`} value={operation.duration} onChange={(event) => setOperation({ ...operation, duration: event.target.value })} data-testid="audio-edit-duration" />
                ) : (
                  <input aria-label="End seconds" type="number" className={`${fieldClass} w-16`} value={operation.end} onChange={(event) => setOperation({ ...operation, end: event.target.value })} data-testid="audio-edit-end" />
                )}
                {operation.type === "gain" ? (
                  <input aria-label="Gain dB" type="number" className={`${fieldClass} w-14`} value={operation.db} onChange={(event) => setOperation({ ...operation, db: event.target.value })} data-testid="audio-edit-db" />
                ) : null}
                <Button size="xs" variant="outline" disabled={studio.busy} onClick={addEdit} data-testid="audio-edit-add">
                  Add edit
                </Button>
                <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void studio.call<AudioProjectDetail>({ kind: "undoAudio", projectId: detail.project.id, sourceId }).then(show)} data-testid="audio-undo">
                  Undo
                </Button>
                <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void studio.call<AudioProjectDetail>({ kind: "redoAudio", projectId: detail.project.id, sourceId }).then(show)} data-testid="audio-redo">
                  Redo
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Select value={toSelectValue(bitDepth)} onValueChange={(value) => setBitDepth(fromSelectValue(value) as typeof bitDepth)}>
                  <SelectTrigger aria-label="Bit depth" data-testid="audio-render-depth" className="justify-between">
                    <SelectValue placeholder="Select a bit depth" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="16">16-bit</SelectItem>
                    <SelectItem value="24">24-bit</SelectItem>
                    <SelectItem value="32f">32-bit float</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={toSelectValue(clipPolicy)} onValueChange={(value) => setClipPolicy(fromSelectValue(value) as typeof clipPolicy)}>
                  <SelectTrigger aria-label="Clipping" data-testid="audio-render-clip" className="justify-between">
                    <SelectValue placeholder="Select a clipping policy" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="error">Refuse clipping</SelectItem>
                    <SelectItem value="clamp">Clamp</SelectItem>
                    <SelectItem value="normalize">Normalize</SelectItem>
                  </SelectContent>
                </Select>
                <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void studio.call<AudioProjectDetail>({ kind: "renderAudio", projectId: detail.project.id, sourceId, bitDepth, clipPolicy }).then(show)} data-testid="audio-render">
                  Render
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1" data-testid="audio-separate-row">
                <Select value={toSelectValue(routeId)} onValueChange={(value) => {
                  setRouteId(fromSelectValue(value));
                  setStem(detail.routes.find((entry) => entry.id === fromSelectValue(value))?.stems?.[0] ?? "");
                }}>
                  <SelectTrigger aria-label="Separation route" data-testid="audio-separate-route" className="justify-between">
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
                {route?.textGuided ? (
                  <input aria-label="Sound to separate" placeholder="Describe the sound, e.g. a dog barking" className={`${fieldClass} w-56`} value={query} onChange={(event) => setQuery(event.target.value)} data-testid="audio-separate-query" />
                ) : route?.stems?.length ? (
                  <Select value={toSelectValue(stem)} onValueChange={(value) => setStem(fromSelectValue(value))}>
                    <SelectTrigger aria-label="Stem" data-testid="audio-separate-stem" className="justify-between">
                      <SelectValue placeholder="Select a stem" />
                    </SelectTrigger>
                    <SelectContent>
                      {route.stems.map((name) => (
                        <SelectItem key={name} value={name}>
                          {name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                <Button size="xs" variant="outline" disabled={studio.busy || !route?.available || (route.textGuided === true && !query.trim())} onClick={separate} data-testid="audio-separate">
                  {route?.area === "restoration" ? "Restore" : "Separate"}
                </Button>
              </div>
              {route ? <p className="text-ui-xs text-foreground-subtle">{route.limits}</p> : null}
            </>
          ) : null}
          {detail.lastResult ? (
            <div className="text-ui-xs" data-testid="audio-last-result" data-kind={detail.lastResult.kind}>
              {detail.lastResult.message}
              {report?.reconstruction ? ` · target + residual = source within ${report.reconstruction.maxAbsError.toExponential(2)}` : ""}
              {report?.elapsedMs ? ` · ${(report.elapsedMs / 1000).toFixed(1)} s` : ""}
            </div>
          ) : null}
          {detail.renders.length > 0 ? (
            <div className="text-ui-xs text-foreground-subtle" data-testid="audio-renders">
              Renders: {detail.renders.map((entry) => entry.file).join(", ")}
            </div>
          ) : null}
          <details className="text-ui-xs" data-testid="audio-history">
            <summary className="cursor-pointer text-foreground-subtle">History ({detail.history.length})</summary>
            {detail.history.map((entry) => (
              <div key={entry.seq}>
                {entry.seq} {entry.at} {entry.action} {entry.source ?? ""}
              </div>
            ))}
          </details>
        </>
      ) : null}
    </div>
  );
}
