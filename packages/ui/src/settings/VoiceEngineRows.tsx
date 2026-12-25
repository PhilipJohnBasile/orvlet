import { useState } from "react";
import { describeEngineVoiceId, type OrvletEngineVoice, type VoiceDictationEngine } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

// Settings → Voice rows that use the Orvlet Engine: Transcription (specs/voice-input.md,
// "Transcription engine") and Read aloud voice (specs/task-quick-actions.md §7).

const SYSTEM_READ_ALOUD_VOICE = "system";

/**
 * Read aloud voice: the system voice in the window, or an Orvlet Engine voice. The engine's voice
 * list is loaded only when the user asks for it, because listing starts the engine.
 */
export function ReadAloudVoiceRow({
  voice,
  onChange,
}: {
  voice: string | undefined;
  onChange(voice: string): Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const [voices, setVoices] = useState<OrvletEngineVoice[] | null>(null);
  const [loading, setLoading] = useState(false);
  const listEngineVoices = platform?.listEngineVoices?.bind(platform);
  if (!listEngineVoices || !platform?.synthesizeEngineSpeech) return null;
  const load = async () => {
    setLoading(true);
    try {
      const result = await listEngineVoices();
      if (result.ok) setVoices(result.voices);
      else toast(result.message, { variant: "warning" });
    } finally {
      setLoading(false);
    }
  };
  const selected = voices?.find((entry) => entry.id === voice);
  const current = voice ? (selected ? `${selected.name} (${selected.language})` : describeEngineVoiceId(voice)) : "System voice";
  return (
    <SettingsRow
      label="Read aloud voice"
      description="System voice speaks in this window with a voice installed on this Mac. An Orvlet Engine voice is rendered by the bundled Orvlet Engine, also on this Mac. Text never leaves the computer."
      controlLayout="wide"
      control={
        voices ? (
          <Select
            value={voice ?? SYSTEM_READ_ALOUD_VOICE}
            onValueChange={(value) => void onChange(value === SYSTEM_READ_ALOUD_VOICE ? "" : value)}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label="Read aloud voice"
              data-testid="settings-voice-read-aloud-voice"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SYSTEM_READ_ALOUD_VOICE}>System voice</SelectItem>
              {voice && !selected ? <SelectItem value={voice}>{describeEngineVoiceId(voice)} (not installed)</SelectItem> : null}
              {voices.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.name} ({entry.language})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <div className="flex items-center justify-end gap-3">
            <span className="truncate text-ui-base text-foreground-subtle" data-testid="settings-voice-read-aloud-current">
              {current}
            </span>
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={loading}
              data-testid="settings-voice-read-aloud-show-voices"
              onClick={() => void load()}
            >
              {loading ? "Starting the Orvlet Engine…" : "Show engine voices"}
            </Button>
          </div>
        )
      }
    />
  );
}

const PITCH_STEPS = [-12, -9, -6, -3, 0, 3, 6, 9, 12];

/**
 * The requested pitch setting, not a promise of the result: Apple's system voices follow a raised
 * pitch closely (+12 measured about an octave) but lower much less (-12 measured about 2.4 semitones
 * lower on the compact Samantha voice; specs/neural-voice-synthesis.md).
 */
function pitchLabel(step: number): string {
  if (step === 0) return "Voice default";
  const extreme = step === 12 ? " (highest)" : step === -12 ? " (lowest)" : "";
  return `Pitch setting ${step > 0 ? "+" : "−"}${Math.abs(step)}${extreme}`;
}

/**
 * Pitch of the Orvlet Engine voice (specs/neural-voice-synthesis.md): Apple voices apply it as a
 * pitch multiplier. Shown only while an engine voice is chosen.
 */
export function ReadAloudPitchRow({ pitch, onChange }: { pitch: number; onChange(pitch: number): Promise<void> }) {
  const steps = PITCH_STEPS.includes(pitch) ? PITCH_STEPS : [...PITCH_STEPS, pitch].sort((a, b) => a - b);
  return (
    <SettingsRow
      label="Voice pitch"
      description="Raises or lowers the Orvlet Engine voice for Read aloud and voice mode. Apple voices raise pitch fully but lower it only slightly, so negative settings sound close to the default. Rendering stays on this Mac."
      controlLayout="wide"
      control={
        <Select value={String(pitch)} onValueChange={(value) => void onChange(Number(value))}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label="Voice pitch"
            data-testid="settings-voice-read-aloud-pitch"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {steps.map((step) => (
              <SelectItem key={step} value={String(step)}>
                {pitchLabel(step)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}

function transcriptionDescription(engine: VoiceDictationEngine): string {
  switch (engine) {
    case "orvletEngine":
      return "Orvlet records while you speak and the bundled Orvlet Engine transcribes after you stop, with the same on-device models. The text appears when you stop.";
    case "localWhisper":
      return "The Orvlet Engine runs a Whisper checkpoint you choose. In voice mode, Silero voice activity detection ends each turn and text streams while you speak. Dictation is transcribed after you stop. Nothing is downloaded and audio stays on this Mac.";
    case "senseVoice":
      return "Orvlet records while you speak and SenseVoice, from the local speech models below, transcribes after you stop. Voice mode and the wake word keep the on-device recognizer. Nothing is downloaded and audio stays on this Mac.";
    case "granite-speech5":
      return "Orvlet records while you speak and Granite-Speech 5.0 470M TurboCTC (Apache-2.0), from the local speech models below, transcribes after you stop. Voice mode and the wake word keep the on-device recognizer. Nothing is downloaded and audio stays on this Mac.";
    case "phonon2":
      return "Orvlet records while you speak and Gradium Phonon 2 (CC-BY-4.0), from the local speech models below, transcribes after you stop. Voice mode and the wake word keep the on-device recognizer. Nothing is downloaded and audio stays on this Mac.";
    case "ming3-asr":
      return "Orvlet records while you speak and Ming 3.0 ASR tiny (Apache-2.0), from the local speech models below, transcribes after you stop. Voice mode and the wake word keep the on-device recognizer. Nothing is downloaded and audio stays on this Mac.";
    default:
      return "Text appears in the draft as you speak.";
  }
}

/** Dictation transcription: live on this Mac, or recorded and transcribed by the Orvlet Engine. */
export function TranscriptionEngineRow({
  engine,
  disabled,
  onChange,
}: {
  engine: VoiceDictationEngine;
  disabled: boolean;
  onChange(engine: VoiceDictationEngine): Promise<void>;
}) {
  return (
    <SettingsRow
      label="Transcription"
      description={transcriptionDescription(engine)}
      controlLayout="wide"
      control={
        <Select value={engine} disabled={disabled} onValueChange={(value) => void onChange(value as VoiceDictationEngine)}>
          <SelectTrigger
            size="lg"
            className="w-full min-w-0 justify-between"
            aria-label="Transcription"
            data-testid="settings-voice-dictation-engine"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="onDevice">On this Mac, as you speak</SelectItem>
            <SelectItem value="orvletEngine">Orvlet Engine, after you stop</SelectItem>
            <SelectItem value="localWhisper">Local Whisper with Silero VAD (Orvlet Engine)</SelectItem>
            <SelectItem value="senseVoice">SenseVoice (local model), after you stop</SelectItem>
            <SelectItem value="granite-speech5">Granite-Speech 5.0 470M TurboCTC (local model), after you stop</SelectItem>
            <SelectItem value="phonon2">Gradium Phonon 2 (local model), after you stop</SelectItem>
            <SelectItem value="ming3-asr">Ming 3.0 ASR tiny (local model), after you stop</SelectItem>
          </SelectContent>
        </Select>
      }
    />
  );
}

/**
 * A local model folder for `localWhisper` (specs/voice-silero-whisper-v153-row1124.md). Choosing a
 * folder only saves its path; the Orvlet Engine checks and loads it when a voice session starts.
 */
export function LocalSpeechModelRow({
  label,
  description,
  path,
  testId,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  path: string | undefined;
  testId: string;
  disabled: boolean;
  onChange(path: string): Promise<void>;
}) {
  const platform = useOptionalPlatform();
  if (!platform?.selectDirectory) return null;
  const choose = async () => {
    const selected = await platform.selectDirectory();
    if (selected) await onChange(selected);
  };
  return (
    <SettingsRow
      label={label}
      description={description}
      controlLayout="wide"
      control={
        <div className="flex min-w-0 items-center justify-end gap-3">
          <span className="min-w-0 truncate text-ui-base text-foreground-subtle" title={path} data-testid={`${testId}-path`}>
            {path ?? "Not chosen"}
          </span>
          <Button type="button" size="lg" variant="outline" disabled={disabled} data-testid={testId} onClick={() => void choose()}>
            Choose…
          </Button>
        </div>
      }
    />
  );
}
