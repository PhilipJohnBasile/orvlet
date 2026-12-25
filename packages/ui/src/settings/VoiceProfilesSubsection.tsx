/**
 * Settings → Voice → Voice profiles (specs/local-speech-routes.md, "Desktop", row 1271): consented
 * reference voices kept under the Orvlet data root by `orvlet speech profile`. The consent statement
 * is shown verbatim and must be ticked; the clip is a WAV the user chose in the system picker or a
 * recording made here with the voice capture path (which opens the microphone only on Record).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  VOICE_PROFILE_CONSENT_STATEMENT,
  type VoiceEvent,
  type VoiceProfileClip,
  type VoiceProfileSummary,
} from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** The profile list, refreshed after each change. */
export function useVoiceProfiles(): { profiles: VoiceProfileSummary[] | null; problem: string | null; refresh(): Promise<void> } {
  const platform = useOptionalPlatform();
  const [profiles, setProfiles] = useState<VoiceProfileSummary[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!platform?.listVoiceProfiles) return;
    try {
      const result = await platform.listVoiceProfiles();
      if (result.ok) {
        setProfiles(result.profiles);
        setProblem(null);
      } else {
        setProblem(result.message);
      }
    } catch (error) {
      logger.warn("[voice] voice profile list failed", error);
    }
  }, [platform]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { profiles, problem, refresh };
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function VoiceProfilesSubsection({
  profiles,
  problem,
  refresh,
  chosenProfileId,
  onChosenDeleted,
}: {
  profiles: VoiceProfileSummary[] | null;
  problem: string | null;
  refresh(): Promise<void>;
  chosenProfileId: string | undefined;
  /** The deleted profile was the Read aloud / voice mode voice: go back to the system voice. */
  onChosenDeleted?(): Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const [consented, setConsented] = useState(false);
  const [name, setName] = useState("");
  const [transcript, setTranscript] = useState("");
  const [clip, setClip] = useState<VoiceProfileClip | null>(null);
  const [recording, setRecording] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<VoiceProfileSummary | null>(null);
  const recordingRef = useRef<string | null>(null);
  recordingRef.current = recording;

  // A recording ends with the dictation `ended` event of this window, carrying the clip Main holds.
  useEffect(() => {
    if (!platform?.onVoiceDictationEvent) return;
    return platform.onVoiceDictationEvent((event: VoiceEvent) => {
      if (event.type !== "ended" || event.sessionId !== recordingRef.current) return;
      setRecording(null);
      if (event.clip) setClip(event.clip);
      else if (event.reason === "error") toast(event.error?.message ?? "The recording failed.", { variant: "warning" });
    });
  }, [platform]);

  if (!platform?.listVoiceProfiles || !platform.createVoiceProfile) return null;

  const chooseFile = async () => {
    const chosen = await platform.chooseVoiceProfileClip?.();
    if (chosen) setClip(chosen);
  };
  const toggleRecording = async () => {
    if (recording) {
      await platform.stopVoiceDictation?.(recording);
      return;
    }
    const started = await platform.startVoiceProfileRecording?.();
    if (!started) return;
    if (started.ok) {
      setClip(null);
      setRecording(started.sessionId);
    } else {
      toast(started.message, { variant: "warning" });
    }
  };
  const create = async () => {
    if (!clip || !consented) return;
    setBusy(true);
    try {
      const result = await platform.createVoiceProfile!({
        name: name.trim(),
        transcript: transcript.trim(),
        consent: VOICE_PROFILE_CONSENT_STATEMENT,
        clipId: clip.clipId,
      });
      if (!result.ok) {
        toast(result.message, { variant: "warning" });
        if (clip.source === "recording") setClip(null);
        return;
      }
      toast(`Created voice profile ${result.profile.name}.`);
      setName("");
      setTranscript("");
      setClip(null);
      setConsented(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const remove = async (profile: VoiceProfileSummary) => {
    const result = await platform.deleteVoiceProfile?.(profile.id);
    if (result && !result.ok) toast(result.message, { variant: "warning" });
    else if (profile.id === chosenProfileId) {
      await onChosenDeleted?.();
      toast("The deleted profile was the Read aloud and voice mode voice; the system voice is used until you choose another.");
    }
    await refresh();
  };
  const ready = consented && clip !== null && name.trim().length > 0 && transcript.trim().length > 0 && !busy && !recording;

  return (
    <SettingsSubsection
      title="Voice profiles"
      description="A synthetic voice made from a short recording of someone who agreed to it. Profiles stay in Orvlet's data folder on this Mac and are never uploaded; deleting one removes its recording."
    >
      <div className="border-t border-border px-4 py-3 first:border-t-0" data-testid="settings-voice-profile-consent">
        <label className="flex items-start gap-3 text-ui-base text-foreground">
          <Checkbox
            checked={consented}
            onCheckedChange={(checked) => setConsented(checked === true)}
            aria-label="Consent to creating a synthetic voice"
            data-testid="settings-voice-profile-consent-check"
            className="mt-1"
          />
          <span>
            <span className="block font-medium">Consent</span>
            <span className="block text-foreground-subtle" data-testid="settings-voice-profile-consent-statement">
              “{VOICE_PROFILE_CONSENT_STATEMENT}”
            </span>
          </span>
        </label>
      </div>
      <SettingsRow
        label="Name"
        controlLayout="wide"
        control={
          <Input
            value={name}
            maxLength={80}
            placeholder="My voice"
            aria-label="Profile name"
            data-testid="settings-voice-profile-name"
            onChange={(event) => setName(event.target.value)}
          />
        }
      />
      <SettingsRow
        label="Words spoken in the clip"
        description="Exactly what is said in the recording; the model conditions on it."
        controlLayout="stacked"
        control={
          <Textarea
            value={transcript}
            maxLength={1_000}
            rows={2}
            aria-label="Words spoken in the clip"
            data-testid="settings-voice-profile-transcript"
            onChange={(event) => setTranscript(event.target.value)}
          />
        }
      />
      <SettingsRow
        label="Recording"
        description={
          clip
            ? `${clip.source === "recording" ? "Recorded" : "Chosen"}: ${clip.name}`
            : recording
              ? "Recording… press Stop when you have finished the words above."
              : "A WAV clip of 2 to 30 seconds."
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" size="lg" variant="outline" disabled={Boolean(recording)} data-testid="settings-voice-profile-import" onClick={() => void chooseFile()}>
              Import a recording…
            </Button>
            {platform.startVoiceProfileRecording ? (
              <Button type="button" size="lg" variant="outline" data-testid="settings-voice-profile-record" onClick={() => void toggleRecording()}>
                {recording ? "Stop" : "Record"}
              </Button>
            ) : null}
          </div>
        }
      />
      <div className="flex justify-end border-t border-border px-4 py-3">
        <Button type="button" size="lg" disabled={!ready} data-testid="settings-voice-profile-create" onClick={() => void create()}>
          {busy ? "Creating…" : "Create profile"}
        </Button>
      </div>
      {problem ? (
        <div className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-voice-profile-problem">
          {problem}
        </div>
      ) : null}
      {(profiles ?? []).map((profile) => (
        <SettingsRow
          key={profile.id}
          label={<span data-testid="settings-voice-profile-row">{profile.name}</span>}
          description={`${profile.seconds.toFixed(1)} s ${profile.consent.source === "recording" ? "recording" : "file"} · consent given ${formatWhen(profile.consent.givenAt)}`}
          control={
            <Button type="button" size="lg" variant="outline" data-testid={`settings-voice-profile-delete-${profile.id}`} onClick={() => setConfirmDelete(profile)}>
              Delete
            </Button>
          }
        />
      ))}
      <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the voice profile {confirmDelete?.name}?</AlertDialogTitle>
            <AlertDialogDescription>Its recording and consent record are removed from this Mac. This cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="settings-voice-profile-delete-confirm"
              onClick={() => {
                const profile = confirmDelete;
                setConfirmDelete(null);
                if (profile) void remove(profile);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSubsection>
  );
}
