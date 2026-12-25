// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Audio studio on the design canvas (specs/audio-studio.md, "Interface"): songs, audio projects and
// dubs in the task's project, plus the local routes they use. Every route is local; a route is
// offered only when the user configured its Python and model folder.
import { useCallback, useEffect, useState } from "react";
import type { AudioRoutesConfig, AudioStudioRoutesResponse } from "@orvlet/shared/audio-studio";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { Button } from "@/components/ui/button.js";
import { AudioStudioCaptions } from "./AudioStudioCaptions.js";
import { AudioStudioDubs } from "./AudioStudioDubs.js";
import { AudioStudioEdits } from "./AudioStudioEdits.js";
import { AudioStudioSongs } from "./AudioStudioSongs.js";
import { fieldClass } from "./MovieControls.js";
import { useAudioStudio } from "./useAudioStudio.js";

type Area = "songs" | "audio" | "dubs" | "captions";
const MODEL_KEYS: Array<{ key: keyof AudioRoutesConfig["models"]; label: string }> = [
  { key: "musicgen", label: "MusicGen folder" },
  { key: "melRoformer", label: "Mel-Band RoFormer folder" },
  { key: "htdemucs", label: "HTDemucs folder" },
  { key: "samAudio", label: "SAM-Audio folder" },
  { key: "deepFilterNet", label: "DeepFilterNet folder" },
  { key: "whisper", label: "Whisper folder" },
];

function RoutesPanel({ studio, routes, onSaved }: { studio: ReturnType<typeof useAudioStudio>; routes: AudioStudioRoutesResponse | null; onSaved: (next: AudioStudioRoutesResponse) => void }) {
  const [draft, setDraft] = useState<AudioRoutesConfig>({ version: 1, models: {} });
  useEffect(() => {
    if (routes) setDraft(routes.config);
  }, [routes]);
  const set = (key: keyof AudioRoutesConfig["models"], value: string) =>
    setDraft((current) => {
      const models = { ...current.models };
      if (value.trim()) models[key] = value.trim();
      else delete models[key];
      return { ...current, models };
    });
  const save = async () => {
    const saved = await studio.call<AudioStudioRoutesResponse>({ kind: "saveRoutes", config: draft });
    if (saved) onSaved(saved);
  };
  return (
    <details className="rounded border border-border p-1" data-testid="audio-studio-routes">
      <summary className="cursor-pointer text-foreground-subtle">Local routes</summary>
      <div className="space-y-1 py-1">
        <p className="text-ui-xs text-foreground-subtle">
          Models run in your own Python on this Mac; Orvlet never downloads weights or installs packages. Saved in {routes?.configPath ?? "the audio routes file"}.
        </p>
        <label className="flex items-center gap-1 text-ui-xs">
          <span className="w-44">Python</span>
          <input
            aria-label="Audio Python"
            data-testid="audio-studio-python"
            className={`${fieldClass} w-96`}
            value={draft.python ?? ""}
            onChange={(event) => setDraft((current) => ({ ...current, ...(event.target.value.trim() ? { python: event.target.value.trim() } : { python: undefined }) }))}
          />
        </label>
        {MODEL_KEYS.map(({ key, label }) => (
          <label key={key} className="flex items-center gap-1 text-ui-xs">
            <span className="w-44">{label}</span>
            <input aria-label={label} data-testid={`audio-studio-model-${key}`} className={`${fieldClass} w-96`} value={draft.models[key] ?? ""} onChange={(event) => set(key, event.target.value)} />
          </label>
        ))}
        <Button size="xs" variant="outline" disabled={studio.busy} onClick={() => void save()} data-testid="audio-studio-routes-save">
          Save routes
        </Button>
        <ul className="space-y-0.5" data-testid="audio-studio-route-list">
          {(routes?.routes ?? []).map((route) => (
            <li key={route.id} className="text-ui-xs" data-testid="audio-studio-route" data-route-id={route.id} data-available={route.available ? "yes" : "no"}>
              <span className="font-medium">{route.label}</span> {route.available ? "available" : `unavailable: ${route.reason ?? ""}`}
              {route.license ? <span className="text-foreground-subtle"> · {route.license}</span> : null}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

export function AudioStudioBar({ tab }: { tab: ArtifactSidePaneTab }) {
  const studio = useAudioStudio(tab);
  const [area, setArea] = useState<Area>("songs");
  const [routes, setRoutes] = useState<AudioStudioRoutesResponse | null>(null);
  const refreshRoutes = useCallback(async () => {
    const next = await studio.call<AudioStudioRoutesResponse>({ kind: "routes" }, { quiet: true });
    if (next) setRoutes(next);
  }, [studio.call]);
  useEffect(() => {
    if (studio.available) void refreshRoutes();
  }, [studio.available, refreshRoutes]);
  if (!studio.available) return null;
  return (
    <details className="border-b border-border px-2 py-1 text-ui-sm" data-testid="audio-studio">
      <summary className="cursor-pointer text-foreground-subtle">Audio</summary>
      <div className="space-y-1 py-1">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Audio studio">
          {(
            [
              ["songs", "Songs"],
              ["audio", "Audio edits"],
              ["dubs", "Dubbing"],
              ["captions", "Captions"],
            ] as const
          ).map(([id, label]) => (
            <Button key={id} size="xs" variant={area === id ? "default" : "outline"} role="tab" aria-selected={area === id} data-testid={`audio-studio-tab-${id}`} onClick={() => setArea(id)}>
              {label}
            </Button>
          ))}
          {studio.activeJob ? (
            <Button size="xs" variant="outline" data-testid="audio-studio-cancel" onClick={studio.cancel}>
              Cancel
            </Button>
          ) : null}
          {studio.busy ? <span className="text-foreground-subtle" data-testid="audio-studio-busy">Working…</span> : null}
        </div>
        <RoutesPanel studio={studio} routes={routes} onSaved={setRoutes} />
        {studio.message ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="audio-studio-message" role="status">
            {studio.message}
          </p>
        ) : null}
        {area === "songs" ? <AudioStudioSongs studio={studio} routesVersion={routes} /> : null}
        {area === "audio" ? <AudioStudioEdits studio={studio} routesVersion={routes} /> : null}
        {area === "dubs" ? <AudioStudioDubs studio={studio} routesVersion={routes} /> : null}
        {area === "captions" ? <AudioStudioCaptions tab={tab} studio={studio} routesVersion={routes} /> : null}
      </div>
    </details>
  );
}
