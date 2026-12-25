import { useState } from "react";
import {
  formatSpeakerTranscript,
  speakerLabel,
  type IdentifiedSpeaker,
  type SavedVoiceprints,
  type SpeakerIdentification,
  type VoiceprintsResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

// Settings → Voice → Speaker identification results and saved voiceprints
// (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Desktop entry point"). Every suggestion
// shows its distance, unknown speakers stay unnamed, and a voiceprint is saved only after the user
// typed the person's name and confirmed that this person agreed.

function seconds(value: number): string {
  return value >= 60 ? `${Math.floor(value / 60)} min ${Math.round(value % 60)} s` : `${value.toFixed(1)} s`;
}

function stamp(value: number | null): string {
  if (value === null) return "--:--";
  const whole = Math.floor(value);
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}

function SuggestionText({ speaker }: { speaker: IdentifiedSpeaker }) {
  if (!speaker.suggestion) return <>Unknown speaker</>;
  const { name, distance, maximumDistance } = speaker.suggestion;
  return (
    <>
      Possibly {name} (voice distance {distance.toFixed(2)}, suggestions need {maximumDistance.toFixed(2)} or less). Check
      before relying on it.
    </>
  );
}

/** One detected speaker; "Save voiceprint" asks for the name and the person's consent first. */
function DetectedSpeakerRow({
  identification,
  speaker,
  canSave,
  onSaved,
}: {
  identification: SpeakerIdentification;
  speaker: IdentifiedSpeaker;
  canSave: boolean;
  onSaved(result: VoiceprintsResult): boolean;
}) {
  const platform = useOptionalPlatform();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [saving, setSaving] = useState(false);
  const label = speakerLabel(speaker.id);
  const trimmed = name.trim();
  const save = async () => {
    if (!platform?.saveVoiceprint || !trimmed || !consent) return;
    setSaving(true);
    try {
      const result = await platform.saveVoiceprint({
        diarizationId: identification.diarizationId,
        speaker: speaker.id,
        name: trimmed,
        consent: true,
        consentPerson: trimmed,
      });
      if (onSaved(result)) {
        toast(`Saved a voiceprint for ${trimmed}.`);
        setOpen(false);
        setName("");
        setConsent(false);
      }
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3 first:border-t-0" data-testid={`speaker-identification-speaker-${speaker.id}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {label} · {seconds(speaker.speakingSeconds)}
          </div>
          <div className="mt-1 text-ui-base leading-6 text-foreground-subtle" data-testid={`speaker-identification-suggestion-${speaker.id}`}>
            <SuggestionText speaker={speaker} />
          </div>
        </div>
        {canSave && !open ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0"
            data-testid={`speaker-identification-save-${speaker.id}`}
            onClick={() => setOpen(true)}
          >
            Save voiceprint…
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="space-y-2 rounded-lg border border-border p-3" data-testid={`speaker-identification-consent-${speaker.id}`}>
          <p className="text-ui-base leading-6 text-foreground-subtle">
            This saves a voiceprint of this person&apos;s voice on this Mac, so later recordings can suggest their name. A
            voiceprint is biometric data. Save it only if the person agreed.
          </p>
          <Input
            value={name}
            maxLength={120}
            placeholder="The person's name"
            aria-label={`Name for ${label}`}
            data-testid={`speaker-identification-name-${speaker.id}`}
            onChange={(event) => setName(event.target.value)}
          />
          <label className="flex items-start gap-2 text-ui-base text-foreground">
            <Checkbox
              checked={consent}
              onCheckedChange={(value) => setConsent(value === true)}
              aria-label="The person agreed"
              data-testid={`speaker-identification-agreed-${speaker.id}`}
              className="mt-1"
            />
            <span>{trimmed ? `${trimmed} agreed` : "This person agreed"} to have a voiceprint of their voice saved.</span>
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!trimmed || !consent || saving}
              data-testid={`speaker-identification-confirm-${speaker.id}`}
              onClick={() => void save()}
            >
              Save voiceprint
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function IdentificationResult({
  identification,
  canSave,
  onSaved,
}: {
  identification: SpeakerIdentification;
  canSave: boolean;
  onSaved(result: VoiceprintsResult): boolean;
}) {
  const { transcript } = identification;
  const platform = useOptionalPlatform();
  const copyTranscript = async () => {
    const text = formatSpeakerTranscript(identification);
    try {
      if (platform?.writeClipboardText) await platform.writeClipboardText(text);
      else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error("clipboard-unavailable");
      toast("Copied the transcript.");
    } catch {
      toast("Could not copy the transcript.");
    }
  };
  return (
    <SettingsSubsection
      title={`Speakers in ${identification.fileName}`}
      description={`${identification.speakers.length} ${identification.speakers.length === 1 ? "speaker" : "speakers"} in ${seconds(identification.durationSeconds)}; people talked over each other for ${seconds(identification.overlapSeconds)}.${identification.suggestionsAvailable ? "" : " The voiceprint file is unreadable, so no names are suggested."}`}
    >
      <div data-testid="speaker-identification-result" data-diarization-id={identification.diarizationId}>
        {identification.speakers.map((speaker) => (
          <DetectedSpeakerRow
            key={speaker.id}
            identification={identification}
            speaker={speaker}
            canSave={canSave && identification.suggestionsAvailable}
            onSaved={onSaved}
          />
        ))}
        {transcript ? (
          <div className="space-y-1 border-t border-border px-4 py-3" data-testid="speaker-identification-transcript">
            <div className="text-ui-base font-medium text-foreground">
              Transcript{" "}
              <span className="font-normal text-foreground-subtle">
                ({transcript.assignment === "speaker_runs"
                  ? "Whisper transcribed each speaker's turn"
                  : "words matched to speakers by their timing"}
                )
              </span>
            </div>
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="outline" data-testid="speaker-identification-copy-transcript" onClick={() => void copyTranscript()}>
                Copy transcript
              </Button>
            </div>
            {transcript.segments.map((segment, index) => {
              const speaker = identification.speakers.find((entry) => entry.id === segment.speaker);
              const who = segment.speaker
                ? `${speakerLabel(segment.speaker)}${speaker?.suggestion ? ` (possibly ${speaker.suggestion.name})` : ""}`
                : "Unassigned";
              return (
                <p key={index} className="select-text text-ui-base leading-6 text-foreground" data-speaker={segment.speaker ?? ""}>
                  <span className="font-mono text-foreground-subtle">{stamp(segment.start)}</span>{" "}
                  <span className="font-medium">{who}:</span> {segment.text}
                </p>
              );
            })}
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}

export function VoiceprintRows({ saved, onChanged }: { saved: SavedVoiceprints | null; onChanged(result: VoiceprintsResult): boolean }) {
  const platform = useOptionalPlatform();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  if (!saved) return null;
  const remove = async (request: { id: string } | { all: true }) => {
    if (!platform?.deleteVoiceprint) return;
    if (onChanged(await platform.deleteVoiceprint(request))) toast("all" in request ? "Deleted all voiceprints." : "Deleted the voiceprint.");
  };
  const rename = async (id: string) => {
    if (!platform?.renameVoiceprint || !name.trim()) return;
    if (onChanged(await platform.renameVoiceprint({ id, name: name.trim() }))) setRenaming(null);
  };
  return (
    <SettingsSubsection
      title="Saved voiceprints"
      description="Kept only on this Mac. Deleting one also removes it from recordings analysed earlier in this session; transcripts you already saved are not changed."
    >
      <div data-testid="speaker-identification-voiceprints" data-readable={saved.readable ? "true" : "false"}>
        {!saved.readable ? (
          <SettingsRow
            label="Voiceprint file unreadable"
            description={`${saved.error ?? "The voiceprint file is unreadable."} Names are not suggested and nothing can be saved until you delete all voiceprints.`}
            control={
              <Button type="button" size="sm" variant="outline" data-testid="speaker-identification-delete-all" onClick={() => void remove({ all: true })}>
                Delete all
              </Button>
            }
          />
        ) : saved.voiceprints.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">No voiceprints are saved.</p>
        ) : (
          <>
            {saved.voiceprints.map((entry) => (
              <SettingsRow
                key={entry.id}
                label={entry.name}
                description={
                  entry.consentPerson && entry.consentConfirmedAt
                    ? `You confirmed that ${entry.consentPerson} agreed on ${new Date(entry.consentConfirmedAt).toLocaleDateString()}.`
                    : "No consent record (saved by an older version)."
                }
                controlLayout="wide"
                control={
                  renaming === entry.id ? (
                    <div className="flex items-center gap-2">
                      <Input value={name} maxLength={120} aria-label={`New name for ${entry.name}`} onChange={(event) => setName(event.target.value)} />
                      <Button type="button" size="sm" disabled={!name.trim()} onClick={() => void rename(entry.id)}>
                        Rename
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-end gap-2" data-testid={`speaker-identification-voiceprint-${entry.id}`}>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setRenaming(entry.id);
                          setName(entry.name);
                        }}
                      >
                        Rename…
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`speaker-identification-delete-${entry.id}`}
                        onClick={() => void remove({ id: entry.id })}
                      >
                        Delete
                      </Button>
                    </div>
                  )
                }
              />
            ))}
            <SettingsRow
              label="Delete all voiceprints"
              description="Removes every saved voiceprint from this Mac."
              control={
                <Button type="button" size="sm" variant="outline" data-testid="speaker-identification-delete-all" onClick={() => void remove({ all: true })}>
                  Delete all
                </Button>
              }
            />
          </>
        )}
      </div>
    </SettingsSubsection>
  );
}
