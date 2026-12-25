import { useCallback, useEffect, useRef, useState } from "react";
import {
  NEURAL_SPEECH_EMOTIONS,
  NEURAL_SPEECH_VOICE_IDS,
  orvletEngineLicenseAcceptanceKey,
  type NeuralSpeechEmotion,
  type NeuralSpeechStatus,
  type NeuralSpeechVoiceId,
  type NeuralSpeechResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { DEFAULT_NEURAL_SPEECH_VOICE } from "@/v4/engineSpeechSelection.js";

// Settings → Voice → Read aloud rows for the neural voice (specs/neural-voice-synthesis.md).
// Nothing here downloads unless the user presses Download, and the engine is asked for the model's
// state only after the user chose the neural voice.

export type ReadAloudVoiceSource =
  | "system"
  | "neural"
  | "kokoro"
  | "maya2"
  | "voiceProfile"
  | "designedVoice"
  | "voxcpm2"
  | "zonos2"
  | "fish-s2-pro";

const EMOTION_LABELS: Record<NeuralSpeechEmotion, string> = {
  neutral: "Neutral",
  calm: "Calm",
  friendly: "Friendly",
  excited: "Excited",
  serious: "Serious",
};

const VOICE_FALLBACK_NAMES: Record<NeuralSpeechVoiceId, string> = {
  ryan: "Ryan",
  aiden: "Aiden",
  "ono-anna": "Ono Anna",
  sohee: "Sohee",
  eric: "Eric",
  dylan: "Dylan",
  serena: "Serena",
  vivian: "Vivian",
  "uncle-fu": "Uncle Fu",
};

export function formatGigabytes(bytes: number): string {
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

/** System voices (today's path) or the downloaded neural voice. */
export function ReadAloudSourceRow({
  source,
  onChange,
  localRoutes = false,
}: {
  source: ReadAloudVoiceSource;
  onChange(source: ReadAloudVoiceSource): Promise<void>;
  /** Kokoro and voice profiles through `orvlet speech` (specs/local-speech-routes.md, "Desktop"). */
  localRoutes?: boolean;
}) {
  return (
    <SettingsRow
      label="Voice type"
      description="Read aloud and voice mode speak with this. System voices are the voices installed on this Mac. The neural voice is a speech model you download once. Kokoro, voice profiles and designed voices use the local speech models below. All of them run only on this Mac."
      controlLayout="wide"
      control={
        <Select
          value={source}
          onValueChange={(value) =>
            void onChange(
              value === "neural" ||
                value === "kokoro" ||
                value === "maya2" ||
                value === "voiceProfile" ||
                value === "designedVoice" ||
                value === "voxcpm2" ||
                value === "zonos2" ||
                value === "fish-s2-pro"
                ? value
                : "system",
            )
          }
        >
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label="Voice type"
            data-testid="settings-voice-read-aloud-source"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="system">System voices</SelectItem>
            <SelectItem value="neural">Neural voice (Qwen3-TTS, on this Mac)</SelectItem>
            {localRoutes || source === "kokoro" ? <SelectItem value="kokoro">Kokoro (local model)</SelectItem> : null}
            {localRoutes || source === "maya2" ? <SelectItem value="maya2">Maya 2 Native (local model)</SelectItem> : null}
            {localRoutes || source === "voxcpm2" ? <SelectItem value="voxcpm2">VoxCPM2 (local model)</SelectItem> : null}
            {localRoutes || source === "zonos2" ? <SelectItem value="zonos2">Zonos 2 (local model)</SelectItem> : null}
            {localRoutes || source === "fish-s2-pro" ? <SelectItem value="fish-s2-pro">Fish Audio S2 Pro (local model)</SelectItem> : null}
            {localRoutes || source === "voiceProfile" ? <SelectItem value="voiceProfile">Voice profile (local model)</SelectItem> : null}
            {localRoutes || source === "designedVoice" ? <SelectItem value="designedVoice">Designed voice (local model)</SelectItem> : null}
          </SelectContent>
        </Select>
      }
    />
  );
}

/**
 * The neural speech model's state from the engine. Polls once a second while a download runs and
 * stops when it ends or the rows unmount.
 */
export function useNeuralSpeechStatus(): {
  status: NeuralSpeechStatus | null;
  error: string | null;
  busy: boolean;
  run(action: "install" | "cancel" | "remove"): Promise<void>;
} {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<NeuralSpeechStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const apply = useCallback((result: NeuralSpeechResult | undefined) => {
    if (!alive.current || !result) return;
    if (result.ok) {
      setStatus(result.status);
      setError(null);
    } else setError(result.message);
  }, []);
  const refresh = useCallback(async () => {
    apply(await platform?.getNeuralSpeechStatus?.().catch((reason: unknown) => ({ ok: false as const, message: String(reason) })));
  }, [apply, platform]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);
  const downloading = status?.state === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void refresh(), 1_000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);
  const run = async (action: "install" | "cancel" | "remove") => {
    if (!platform) return;
    // Only this Download action carries the licence acceptance, keyed to the licence the engine's
    // status surfaces; status checks and the other actions never send one.
    const operation =
      action === "install"
        ? platform.installNeuralSpeech
          ? () =>
              platform.installNeuralSpeech?.(
                status?.licenseDetails?.requiresAcceptance
                  ? orvletEngineLicenseAcceptanceKey(status.licenseDetails)
                  : undefined,
              )
          : undefined
        : action === "cancel"
          ? platform.cancelNeuralSpeechInstall?.bind(platform)
          : platform.removeNeuralSpeech?.bind(platform);
    if (!operation) return;
    setBusy(true);
    try {
      const result = await operation();
      apply(result);
      if (result && !result.ok) toast(result.message, { variant: "warning" });
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return { status, error, busy, run };
}

/**
 * The licence state Download shows before anything is fetched (specs/neural-voice-synthesis.md,
 * "Model licences and acceptance"): what the conversion repository states, what the upstream Qwen
 * weights state, and that pressing Download is the acceptance. Falls back to the pinned facts when
 * an older engine does not surface them.
 */
function describeLicense(status: NeuralSpeechStatus): string {
  const stated = status.licenseDetails?.summary ?? "The model card states no license, so you may not have the right to use this model.";
  const upstream =
    status.upstreamRepository && status.upstreamLicense
      ? ` The upstream ${status.upstreamRepository} weights it converts are stated as ${status.upstreamLicense}.`
      : " The upstream Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice weights it converts are stated as apache-2.0.";
  const acceptance = status.licenseDetails?.requiresAcceptance
    ? " Pressing Download accepts the licence as stated."
    : "";
  return `Licence: ${stated}${upstream}${acceptance}`;
}

function describeStatus(status: NeuralSpeechStatus | null, error: string | null): string {
  if (error) return error;
  if (!status) return "Checking the neural speech model…";
  switch (status.state) {
    case "installed":
      return `${status.name} is installed (${formatGigabytes(status.installedBytes ?? 0)}). Speech is generated on this Mac without the network.`;
    case "downloading": {
      const total = status.totalBytes ?? 0;
      const received = status.receivedBytes ?? 0;
      if (total <= 0) return `Preparing the ${status.name} download…`;
      const percent = Math.min(100, Math.floor((received / total) * 100));
      return `Downloading ${status.name}: ${formatGigabytes(received)} of ${formatGigabytes(total)} (${percent}%), file ${status.filesDone ?? 0} of ${status.filesTotal ?? 0}.`;
    }
    case "failed":
      return `The download or installed model failed: ${status.error ?? "unknown error"} ${describeLicense(status)}`;
    case "unavailable":
      return status.error ?? "Neural speech is unavailable in this Orvlet Engine.";
    default:
      return `${status.name} is not installed. Download about ${formatGigabytes(status.expectedBytes)} from Hugging Face (argmaxinc/ttskit-coreml and the Qwen3 tokenizer). ${describeLicense(status)} Nothing is downloaded until you press Download.`;
  }
}

/** The neural speech model: state, Download, Cancel and Remove. */
export function NeuralSpeechModelRow({
  state,
}: {
  state: ReturnType<typeof useNeuralSpeechStatus>;
}) {
  const { status, error, busy, run } = state;
  const phase = status?.state;
  return (
    <SettingsRow
      label="Neural speech model"
      description={describeStatus(status, error)}
      controlLayout="wide"
      control={
        <div className="flex items-center justify-end gap-3" data-testid="settings-voice-neural-model" data-state={phase ?? "unknown"}>
          {phase === "downloading" ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={busy}
              data-testid="settings-voice-neural-cancel"
              onClick={() => void run("cancel")}
            >
              Cancel download
            </Button>
          ) : phase === "installed" ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={busy}
              data-testid="settings-voice-neural-remove"
              onClick={() => void run("remove")}
            >
              Remove
            </Button>
          ) : phase === "not_installed" || phase === "failed" ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={busy}
              data-testid="settings-voice-neural-download"
              onClick={() => void run("install")}
            >
              {phase === "failed" ? "Download again" : "Download"}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

/** The neural speaker. */
export function NeuralVoiceRow({
  voice,
  status,
  onChange,
}: {
  voice: NeuralSpeechVoiceId | undefined;
  status: NeuralSpeechStatus | null;
  onChange(voice: NeuralSpeechVoiceId): Promise<void>;
}) {
  const voices = status?.voices.length
    ? status.voices
    : NEURAL_SPEECH_VOICE_IDS.map((id) => ({ id, name: VOICE_FALLBACK_NAMES[id], language: "", description: "" }));
  return (
    <SettingsRow
      label="Neural voice"
      description="Read aloud and voice mode render replies as English. Each voice is listed with the language it sounds most natural in."
      controlLayout="wide"
      control={
        <Select value={voice ?? DEFAULT_NEURAL_SPEECH_VOICE} onValueChange={(value) => void onChange(value as NeuralSpeechVoiceId)}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label="Neural voice"
            data-testid="settings-voice-neural-voice"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {voices.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.language ? `${entry.name} (${entry.language})` : entry.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}

/** The neural voice's speaking style; each choice is one fixed instruction, never inferred. */
export function NeuralEmotionRow({
  emotion,
  onChange,
}: {
  emotion: NeuralSpeechEmotion | undefined;
  onChange(emotion: NeuralSpeechEmotion): Promise<void>;
}) {
  return (
    <SettingsRow
      label="Speaking style"
      description="Applied to every reply the neural voice reads. Orvlet never picks a style from the text."
      controlLayout="wide"
      control={
        <Select value={emotion ?? "neutral"} onValueChange={(value) => void onChange(value as NeuralSpeechEmotion)}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label="Speaking style"
            data-testid="settings-voice-neural-emotion"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NEURAL_SPEECH_EMOTIONS.map((entry) => (
              <SelectItem key={entry} value={entry}>
                {EMOTION_LABELS[entry]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}

/** All neural rows; mounted only while the neural voice is the chosen source. */
export function NeuralSpeechRows({
  voice,
  emotion,
  onVoiceChange,
  onEmotionChange,
}: {
  voice: NeuralSpeechVoiceId | undefined;
  emotion: NeuralSpeechEmotion | undefined;
  onVoiceChange(voice: NeuralSpeechVoiceId): Promise<void>;
  onEmotionChange(emotion: NeuralSpeechEmotion): Promise<void>;
}) {
  const state = useNeuralSpeechStatus();
  return (
    <>
      <NeuralSpeechModelRow state={state} />
      <NeuralVoiceRow voice={voice} status={state.status} onChange={onVoiceChange} />
      <NeuralEmotionRow emotion={emotion} onChange={onEmotionChange} />
    </>
  );
}
