import { useCallback, useEffect, useRef, useState } from "react";
import {
  speakerLabel,
  type SavedVoiceprints,
  type SpeakerDiarizationStatus,
  type SpeakerDiarizationStatusResult,
  type SpeakerIdentification,
  type SpeakerTranscriptSegment,
  type VoiceprintsResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { IdentificationResult, VoiceprintRows } from "@/settings/SpeakerIdentificationResult.js";

// Settings → Voice → Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md,
// "Desktop entry point"). The engine is asked nothing until the user opens the panel, nothing
// downloads until the user presses Download, and a voiceprint is saved only after the user confirms
// that the named person agreed. Suggestions always show their distance; unknown speakers stay unnamed.

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function describeModel(status: SpeakerDiarizationStatus | null, error: string | null): string {
  if (error) return error;
  if (!status) return "Checking the speaker diarization model…";
  switch (status.state) {
    case "installed":
      return `${status.name} is installed (${megabytes(status.installedBytes ?? 0)}${status.license ? `, licence ${status.license}` : ""}). Recordings are analysed on this Mac without the network.`;
    case "downloading": {
      const total = status.totalBytes ?? 0;
      if (total <= 0) return `Preparing the ${status.name} download…`;
      const percent = Math.min(100, Math.floor(((status.receivedBytes ?? 0) / total) * 100));
      return `Downloading ${status.name}: ${megabytes(status.receivedBytes ?? 0)} of ${megabytes(total)} (${percent}%).`;
    }
    case "failed":
      return `The download or installed model failed: ${status.error ?? "unknown error"}`;
    case "unavailable":
      return status.error ?? "Speaker identification is unavailable in this Orvlet Engine.";
    default:
      return `${status.name} is not installed. Download about ${megabytes(status.expectedBytes)} from Hugging Face (${status.repository}). Nothing is downloaded until you press Download.`;
  }
}

function useSpeakerModel() {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<SpeakerDiarizationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const apply = useCallback((result: SpeakerDiarizationStatusResult | undefined) => {
    if (!alive.current || !result) return;
    if (result.ok) {
      setStatus(result.status);
      setError(null);
    } else setError(result.message);
  }, []);
  const refresh = useCallback(async () => {
    apply(
      await platform
        ?.getSpeakerDiarizationStatus?.()
        .catch((reason: unknown) => ({ ok: false as const, message: String(reason) })),
    );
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
    const operation =
      action === "install"
        ? platform.installSpeakerDiarization
        : action === "cancel"
          ? platform.cancelSpeakerDiarizationInstall
          : platform.removeSpeakerDiarization;
    if (!operation) return;
    setBusy(true);
    try {
      const result = await operation.call(platform);
      apply(result);
      if (!result.ok) toast(result.message, { variant: "warning" });
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return { status, error, busy, run };
}

function useVoiceprints() {
  const platform = useOptionalPlatform();
  const [saved, setSaved] = useState<SavedVoiceprints | null>(null);
  const alive = useRef(true);
  const apply = useCallback((result: VoiceprintsResult | undefined): boolean => {
    if (!alive.current || !result) return false;
    if (result.ok) {
      setSaved(result.saved);
      return true;
    }
    toast(result.message, { variant: "warning" });
    return false;
  }, []);
  useEffect(() => {
    alive.current = true;
    void platform?.listVoiceprints?.().then(apply, (reason: unknown) => apply({ ok: false, message: String(reason) }));
    return () => {
      alive.current = false;
    };
  }, [apply, platform]);
  return { saved, apply };
}

/** Everything after the user opened the panel: model, identification, results and voiceprints. */
function SpeakerIdentificationPanel() {
  const platform = useOptionalPlatform();
  const model = useSpeakerModel();
  const voiceprints = useVoiceprints();
  const [running, setRunning] = useState(false);
  const [identification, setIdentification] = useState<SpeakerIdentification | null>(null);
  // Row 2633: speakers and segments the engine streams while the recording is analysed.
  const [liveSpeakers, setLiveSpeakers] = useState<SpeakerIdentification["speakers"]>([]);
  const [liveSegments, setLiveSegments] = useState<readonly SpeakerTranscriptSegment[]>([]);
  useEffect(() => {
    return platform?.onSpeakerIdentificationProgress?.((progress) => {
      if (progress.type === "speakers") setLiveSpeakers(progress.speakers);
      else setLiveSegments((current) => [...current, progress.segment]);
    });
  }, [platform]);
  const installed = model.status?.state === "installed";
  const identify = async (transcribe: boolean) => {
    if (!platform?.identifySpeakers) return;
    setRunning(true);
    setLiveSpeakers([]);
    setLiveSegments([]);
    try {
      const result = await platform.identifySpeakers({ transcribe });
      if (result.ok) setIdentification(result.identification);
      else if (!("cancelled" in result)) toast(result.message, { variant: "warning" });
    } finally {
      setRunning(false);
    }
  };
  const phase = model.status?.state;
  return (
    <>
      <SettingsRow
        label="Speaker diarization model"
        description={describeModel(model.status, model.error)}
        controlLayout="wide"
        control={
          <div className="flex items-center justify-end gap-3" data-testid="speaker-identification-model" data-state={phase ?? "unknown"}>
            {phase === "downloading" ? (
              <Button type="button" size="lg" variant="outline" disabled={model.busy} data-testid="speaker-identification-cancel-download" onClick={() => void model.run("cancel")}>
                Cancel download
              </Button>
            ) : phase === "installed" ? (
              <Button type="button" size="lg" variant="outline" disabled={model.busy || running} data-testid="speaker-identification-remove" onClick={() => void model.run("remove")}>
                Remove
              </Button>
            ) : phase === "not_installed" || phase === "failed" ? (
              <Button type="button" size="lg" variant="outline" disabled={model.busy} data-testid="speaker-identification-download" onClick={() => void model.run("install")}>
                {phase === "failed" ? "Download again" : "Download"}
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        label="Identify speakers in a recording"
        description={
          running
            ? "Identifying speakers on this Mac…"
            : "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording of up to ten minutes. Transcribing uses your transcription setting: on-device recognition, or your local Whisper model."
        }
        controlLayout="wide"
        control={
          running ? (
            <Button type="button" size="lg" variant="outline" data-testid="speaker-identification-stop" onClick={() => void platform?.cancelSpeakerIdentification?.()}>
              Stop
            </Button>
          ) : (
            <div className="flex w-full flex-col items-stretch gap-2">
              <Button type="button" size="lg" variant="outline" disabled={!installed} data-testid="speaker-identification-identify" onClick={() => void identify(false)}>
                Speakers only…
              </Button>
              <Button type="button" size="lg" variant="outline" disabled={!installed} data-testid="speaker-identification-transcribe" onClick={() => void identify(true)}>
                Transcribe with speakers…
              </Button>
            </div>
          )
        }
      />
      {running || liveSpeakers.length || liveSegments.length ? (
        <div className="space-y-1 px-4 pb-3" data-testid="speaker-identification-live">
          {liveSpeakers.map((speaker) => (
            <p key={speaker.id} className="text-ui-xs text-foreground-subtle" data-testid={`speaker-live-${speaker.id}`}>
              {speakerLabel(speaker.id)}: {speaker.speakingSeconds.toFixed(1)} s
              {speaker.turnCount !== undefined ? ` in ${speaker.turnCount} ${speaker.turnCount === 1 ? "turn" : "turns"}` : ""}
              {speaker.suggestion ? ` — possibly ${speaker.suggestion.name} (distance ${speaker.suggestion.distance.toFixed(2)})` : ""}
            </p>
          ))}
          {liveSegments.slice(-6).map((segment, index) => (
            <p key={`${index}-${segment.text.slice(0, 12)}`} className="text-ui-xs text-foreground-subtle" data-testid="speaker-live-segment">
              {segment.speaker ? `${speakerLabel(segment.speaker)}: ` : ""}{segment.text}
            </p>
          ))}
        </div>
      ) : null}
      {identification ? (
        <div className="p-4">
          <IdentificationResult
            identification={identification}
            canSave={voiceprints.saved?.readable !== false}
            onSaved={voiceprints.apply}
          />
        </div>
      ) : null}
      <div className="p-4">
        <VoiceprintRows saved={voiceprints.saved} onChanged={voiceprints.apply} />
      </div>
    </>
  );
}

/** Settings → Voice → Speaker identification; shown when the platform offers it (macOS desktop). */
export function SpeakerIdentificationSubsection() {
  const platform = useOptionalPlatform();
  const [open, setOpen] = useState(false);
  if (!platform?.identifySpeakers) return null;
  return (
    <SettingsSubsection
      title="Speaker identification"
      description="Find who spoke when in a recording, on this Mac. Optionally save a person's voiceprint, with their consent, so later recordings suggest their name."
    >
      {open ? (
        <SpeakerIdentificationPanel />
      ) : (
        <SettingsRow
          label="Speakers in recordings"
          description="Opening this starts the Orvlet Engine. Nothing is downloaded until you press Download."
          control={
            <Button type="button" size="lg" variant="outline" data-testid="speaker-identification-open" onClick={() => setOpen(true)}>
              Open
            </Button>
          }
        />
      )}
    </SettingsSubsection>
  );
}
