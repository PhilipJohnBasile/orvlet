// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings → Voice → Open speech models (row 2991, specs/local-speech-routes.md): read-only local
 * checkpoint discovery, honest license attribution, architecture and memory-fit display, folder
 * pickers, and zero-shot synthesis test for VoxCPM2, IndexTTS, IndexTTS2, Zonos 2 and Fish Audio S2 Pro.
 * Never downloads anything or makes network requests.
 */
import { useCallback, useEffect, useState } from "react";
import {
  OPEN_SPEECH_ASR_MODELS,
  OPEN_SPEECH_MODELS,
  isZeroShotOpenSpeechRouteId,
  type AppSettings,
  type DiscoveredOpenSpeechAsrCheckpoint,
  type DiscoveredOpenSpeechCheckpoint,
  type OpenSpeechAsrRouteId,
  type OpenSpeechRouteId,
  type ZeroShotOpenSpeechRouteId,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { LocalSpeechModelRow } from "@/settings/VoiceEngineRows.js";

const SAMPLE_SENTENCE = "This is how Orvlet speaks locally on this Mac.";

function formatGb(bytes: number): string {
  return `${(bytes / 1_000_000_000).toFixed(bytes >= 10_000_000_000 ? 1 : 2)} GB`;
}

function fitLabel(level: string): string {
  if (level === "fits") return "Fits in memory";
  if (level === "tight") return "Tight memory fit";
  if (level === "too-large") return "Too large for memory";
  return "Fit unknown";
}

const PATH_SETTING_BY_ROUTE: Record<
  OpenSpeechRouteId,
  | "localSpeechVoxcpm2ModelPath"
  | "localSpeechIndexTtsModelPath"
  | "localSpeechIndexTts2ModelPath"
  | "localSpeechZonos2ModelPath"
  | "localSpeechFishS2ProModelPath"
> = {
  voxcpm2: "localSpeechVoxcpm2ModelPath",
  indextts: "localSpeechIndexTtsModelPath",
  indextts2: "localSpeechIndexTts2ModelPath",
  zonos2: "localSpeechZonos2ModelPath",
  "fish-s2-pro": "localSpeechFishS2ProModelPath",
};

const TTS_CAPABILITY_LABELS: Record<OpenSpeechRouteId, readonly string[]> = {
  voxcpm2: ["Zero-shot TTS", "Voice cloning"],
  indextts: ["Voice cloning"],
  indextts2: ["Voice cloning"],
  zonos2: ["Zero-shot TTS"],
  "fish-s2-pro": ["Zero-shot TTS", "Voice cloning", "Inline prosody tags"],
};

const ASR_PATH_SETTING_BY_ROUTE: Record<
  OpenSpeechAsrRouteId,
  | "localSpeechGraniteSpeech5ModelPath"
  | "localSpeechPhonon2ModelPath"
  | "localSpeechMing3AsrModelPath"
> = {
  "granite-speech5": "localSpeechGraniteSpeech5ModelPath",
  phonon2: "localSpeechPhonon2ModelPath",
  "ming3-asr": "localSpeechMing3AsrModelPath",
};

export function OpenSpeechModelsSubsection({
  settings,
  save,
}: {
  settings: Partial<AppSettings>;
  save(patch: Partial<AppSettings>): Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const [discovered, setDiscovered] = useState<readonly DiscoveredOpenSpeechCheckpoint[] | null>(null);
  const [discoveredAsr, setDiscoveredAsr] = useState<readonly DiscoveredOpenSpeechAsrCheckpoint[] | null>(null);
  const [busyRoute, setBusyRoute] = useState<ZeroShotOpenSpeechRouteId | null>(null);
  const [outcomes, setOutcomes] = useState<Readonly<Record<string, string>>>({});

  const refresh = useCallback(async () => {
    if (!platform?.discoverOpenSpeechModels) return;
    try {
      const res = await platform.discoverOpenSpeechModels();
      if (res.ok) {
        setDiscovered(res.models);
        if (res.asrModels) setDiscoveredAsr(res.asrModels);
      }
    } catch {
      // Discovery is optional in mock environments.
    }
  }, [platform]);

  useEffect(() => {
    void refresh();
  }, [
    refresh,
    settings.localSpeechModelsDirectory,
    settings.localSpeechVoxcpm2ModelPath,
    settings.localSpeechIndexTtsModelPath,
    settings.localSpeechIndexTts2ModelPath,
    settings.localSpeechZonos2ModelPath,
    settings.localSpeechFishS2ProModelPath,
    settings.localSpeechGraniteSpeech5ModelPath,
    settings.localSpeechPhonon2ModelPath,
    settings.localSpeechMing3AsrModelPath,
  ]);

  const tryOpenRoute = useCallback(
    async (route: ZeroShotOpenSpeechRouteId, label: string) => {
      if (!platform?.synthesizeLocalSpeech) return;
      setBusyRoute(route);
      setOutcomes((prev) => ({ ...prev, [route]: "Rendering locally…" }));
      try {
        const result = await platform.synthesizeLocalSpeech({ route, text: SAMPLE_SENTENCE, temperature: 0, seed: 0 });
        if (!result.ok) {
          setOutcomes((prev) => ({ ...prev, [route]: result.message }));
          return;
        }
        const rtfText = result.realTimeFactor !== undefined ? `, RTF ${result.realTimeFactor.toFixed(2)}` : "";
        setOutcomes((prev) => ({
          ...prev,
          [route]: `Rendered ${result.seconds.toFixed(1)} s with ${label} (${result.sampleRate} Hz${rtfText}).`,
        }));
        try {
          const url = URL.createObjectURL(new Blob([result.audio.slice().buffer], { type: "audio/wav" }));
          const audio = new Audio(url);
          audio.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
          void Promise.resolve(audio.play()).catch(() => URL.revokeObjectURL(url));
        } catch {
          // Playback unavailable in headless environments.
        }
      } finally {
        setBusyRoute(null);
      }
    },
    [platform],
  );

  return (
    <SettingsSubsection
      title="Open speech models"
      description="VoxCPM2, IndexTTS, IndexTTS2, Zonos 2 and Fish Audio S2 Pro run locally with mlx-audio in your chosen Python. Checkpoints are discovered read-only from your speech models folder or individual model folders; nothing is downloaded."
    >
      <LocalSpeechModelRow
        label="Speech models root folder"
        description="Optional folder scanned read-only for local speech checkpoints (such as mlx-community--VoxCPM2-4bit, mlx-community--IndexTTS, mlx-community--index-tts2-mlx, mlx-community--Zyphra-ZONOS2, mlx-community--fish-audio-s2-pro-8bit)."
        path={settings.localSpeechModelsDirectory}
        testId="settings-local-speech-models-dir"
        disabled={false}
        onChange={(path) => save({ localSpeechModelsDirectory: path })}
      />
      {OPEN_SPEECH_MODELS.map((spec) => {
        const settingKey = PATH_SETTING_BY_ROUTE[spec.routeId];
        const disc = discovered?.find((item) => item.routeId === spec.routeId);
        const license = disc?.license ?? spec.license;
        const zeroShot = isZeroShotOpenSpeechRouteId(spec.routeId) ? spec.routeId : null;
        return (
          <div key={spec.routeId} className="border-t border-border" data-testid={`settings-open-speech-${spec.routeId}`}>
            <LocalSpeechModelRow
              label={`${spec.name} folder`}
              description={`${spec.repository} (${spec.architecture}, ${(disc?.sampleRate ?? spec.sampleRate) / 1000} kHz). ${spec.summary} License: ${license.name}.`}
              path={settings[settingKey] ?? disc?.modelDir}
              testId={`settings-local-speech-${spec.routeId}`}
              disabled={false}
              onChange={(path) => save({ [settingKey]: path })}
            />
            <div className="flex flex-wrap items-center gap-2 px-4 pb-3 text-ui-sm text-foreground-subtle">
              <Badge variant={disc?.installed ? "default" : "secondary"} data-testid={`settings-open-speech-state-${spec.routeId}`}>
                {disc?.installed ? "Discovered on disk" : "Not configured"}
              </Badge>
              <Badge variant="outline" title={license.summary}>
                {license.name}
              </Badge>
              <Badge variant="outline">
                {formatGb(disc?.weightsBytes ?? spec.approxWeightsBytes)}
              </Badge>
              {disc ? (
                <Badge variant="outline" title={disc.memoryFit.explanation} data-testid={`settings-open-speech-fit-${spec.routeId}`}>
                  {fitLabel(disc.memoryFit.level)}
                </Badge>
              ) : null}
              {TTS_CAPABILITY_LABELS[spec.routeId].map((capability) => (
                <Badge
                  key={capability}
                  variant="outline"
                  data-testid={`settings-open-speech-cap-${spec.routeId}-${capability.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`}
                >
                  {capability}
                </Badge>
              ))}
              <p className="w-full text-ui-xs text-foreground-subtle" data-testid={`settings-open-speech-license-disclosure-${spec.routeId}`}>
                Pre-download license disclosure ({spec.repository}, ~{formatGb(spec.approxWeightsBytes)}): {license.name} ({license.category === "restrictive" ? "restrictive — review terms before downloading weights" : "permissive"}). {license.summary}
              </p>
              {spec.referenceRequired ? (
                <span>Uses a consented voice profile or designed voice.</span>
              ) : null}
              {disc && !disc.dependencyReady ? (
                <span className="w-full text-foreground" data-testid={`settings-open-speech-deps-${spec.routeId}`}>
                  Missing local dependency: {disc.missingDependencies.join("; ")}
                </span>
              ) : null}
              {zeroShot && platform?.synthesizeLocalSpeech ? (
                <div className="ml-auto flex items-center gap-2">
                  {outcomes[zeroShot] ? (
                    <span data-testid={`settings-open-speech-try-result-${zeroShot}`}>{outcomes[zeroShot]}</span>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyRoute !== null}
                    data-testid={`settings-open-speech-try-${zeroShot}`}
                    onClick={() => void tryOpenRoute(zeroShot, spec.name)}
                  >
                    {busyRoute === zeroShot ? "Rendering…" : `Try ${spec.name}`}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
      <div className="border-t border-border px-4 py-3" data-testid="settings-open-speech-omnivoice">
        <div className="space-y-1">
          <div className="text-ui-base font-medium text-foreground">OmniVoice (k2-fsa/OmniVoice)</div>
          <p className="text-ui-sm text-foreground-subtle">
            600+ language local TTS supporting zero-shot synthesis, consented reference voice cloning, and instruction-driven voice design from <code>k2-fsa--OmniVoice</code> in your speech models folder via <code>orvlet_omni_speech.py</code>.
          </p>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
          <Badge variant="outline" data-testid="settings-open-speech-cap-omnivoice-zero-shot">Zero-shot TTS</Badge>
          <Badge variant="outline" data-testid="settings-open-speech-cap-omnivoice-cloning">Voice cloning</Badge>
          <Badge variant="outline" data-testid="settings-open-speech-cap-omnivoice-design">Instruction voice design</Badge>
          <Badge variant="outline">Apache-2.0</Badge>
          <p className="w-full text-ui-xs text-foreground-subtle" data-testid="settings-open-speech-license-disclosure-omnivoice">
            Pre-download license disclosure (k2-fsa/OmniVoice): Apache-2.0 (permissive). Discovered read-only when placed locally; voice cloning requires explicit speaker consent.
          </p>
        </div>
      </div>
      {OPEN_SPEECH_ASR_MODELS.map((spec) => {
        const settingKey = ASR_PATH_SETTING_BY_ROUTE[spec.routeId];
        const disc = discoveredAsr?.find((item) => item.routeId === spec.routeId);
        const license = disc?.license ?? spec.license;
        return (
          <div key={spec.routeId} className="border-t border-border" data-testid={`settings-open-speech-${spec.routeId}`}>
            <LocalSpeechModelRow
              label={`${spec.name} folder`}
              description={`${spec.repository} (${spec.architecture}, ${(disc?.sampleRate ?? spec.sampleRate) / 1000} kHz). ${spec.summary} License: ${license.name}.`}
              path={settings[settingKey] ?? disc?.modelDir}
              testId={`settings-local-speech-open-${spec.routeId}`}
              disabled={false}
              onChange={(path) => save({ [settingKey]: path })}
            />
            <div className="flex flex-wrap items-center gap-2 px-4 pb-3 text-ui-sm text-foreground-subtle">
              <Badge variant={disc?.installed ? "default" : "secondary"} data-testid={`settings-open-speech-state-${spec.routeId}`}>
                {disc?.installed ? "Discovered on disk" : "Not configured"}
              </Badge>
              <Badge variant="outline" title={license.summary}>
                {license.name}
              </Badge>
              <Badge variant="outline">
                {formatGb(disc?.weightsBytes ?? spec.approxWeightsBytes)}
              </Badge>
              {disc ? (
                <Badge variant="outline" title={disc.memoryFit.explanation} data-testid={`settings-open-speech-fit-${spec.routeId}`}>
                  {fitLabel(disc.memoryFit.level)}
                </Badge>
              ) : null}
              <p className="w-full text-ui-xs text-foreground-subtle" data-testid={`settings-open-speech-license-disclosure-${spec.routeId}`}>
                Pre-download license disclosure ({spec.repository}, ~{formatGb(spec.approxWeightsBytes)}): {license.name} ({license.category === "restrictive" ? "restrictive — review terms before downloading weights" : "permissive"}). {license.summary} {spec.benchmarkSummary}
              </p>
            </div>
          </div>
        );
      })}
    </SettingsSubsection>
  );
}
