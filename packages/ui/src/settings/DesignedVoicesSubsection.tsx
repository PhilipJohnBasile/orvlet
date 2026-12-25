/**
 * Settings → Voice → Designed voices (row 1636, specs/local-speech-routes.md, "Designed voices" and
 * "Desktop"): describe a voice in words, make preview samples on this Mac with the Qwen3-TTS
 * VoiceDesign folder, play them, keep one as a named voice, rename or delete it. A designed voice is
 * synthetic (made from words, not from a recording), so no consent statement is asked for; nothing
 * is downloaded or sent to a voice service.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_VOICE_DESCRIPTION_CHARS,
  type DesignedVoiceSummary,
  type VoicePreviewSummary,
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
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** The kept designed voices and the previews still waiting for a choice, refreshed after each change. */
export function useDesignedVoices(): {
  voices: DesignedVoiceSummary[] | null;
  previews: VoicePreviewSummary[];
  problem: string | null;
  refresh(): Promise<void>;
} {
  const platform = useOptionalPlatform();
  const [voices, setVoices] = useState<DesignedVoiceSummary[] | null>(null);
  const [previews, setPreviews] = useState<VoicePreviewSummary[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!platform?.listDesignedVoices) return;
    try {
      const [listed, waiting] = await Promise.all([platform.listDesignedVoices(), platform.listVoicePreviews?.() ?? Promise.resolve(null)]);
      if (listed.ok) {
        setVoices(listed.voices);
        setProblem(null);
      } else {
        setProblem(listed.message);
      }
      if (waiting?.ok) setPreviews(waiting.previews);
    } catch (error) {
      logger.warn("[voice] designed voice list failed", error);
    }
  }, [platform]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { voices, previews, problem, refresh };
}

/** Plays one WAV (muted elsewhere by the OS volume, never routed anywhere but this Mac's output). */
function playWav(audio: Uint8Array): void {
  try {
    const url = URL.createObjectURL(new Blob([audio.slice().buffer], { type: "audio/wav" }));
    const element = new Audio(url);
    element.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
    void Promise.resolve(element.play()).catch(() => URL.revokeObjectURL(url));
  } catch {
    // No audio output here; the sample is still kept and can be chosen.
  }
}

function PreviewRows({
  preview,
  name,
  busy,
  onPlay,
  onKeep,
  onDiscard,
}: {
  preview: VoicePreviewSummary;
  name: string;
  busy: boolean;
  onPlay(sample: number): void;
  onKeep(sample: number): void;
  onDiscard(): void;
}) {
  return (
    <div className="border-t border-border" data-testid="settings-designed-voice-preview" data-preview-id={preview.id}>
      <div className="flex items-start justify-between gap-3 px-4 py-3">
        <span className="min-w-0 text-ui-base text-foreground-subtle">
          Samples of “{preview.description}”, each saying “{preview.text}”
        </span>
        <Button type="button" size="lg" variant="outline" disabled={busy} data-testid="settings-designed-voice-discard" onClick={onDiscard}>
          Discard
        </Button>
      </div>
      {preview.samples.map((sample) => (
        <SettingsRow
          key={sample.index}
          label={<span data-testid={`settings-designed-voice-sample-${sample.index}`}>Sample {sample.index}</span>}
          description={`${sample.seconds.toFixed(1)} s`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="lg" variant="outline" data-testid={`settings-designed-voice-play-${sample.index}`} onClick={() => onPlay(sample.index)}>
                Play
              </Button>
              <Button
                type="button"
                size="lg"
                disabled={busy || name.trim().length === 0}
                data-testid={`settings-designed-voice-keep-${sample.index}`}
                onClick={() => onKeep(sample.index)}
              >
                Keep this voice
              </Button>
            </div>
          }
        />
      ))}
    </div>
  );
}

export function DesignedVoicesSubsection({
  designed,
  chosenVoiceId,
  onChosenDeleted,
}: {
  designed: ReturnType<typeof useDesignedVoices>;
  chosenVoiceId: string | undefined;
  /** The deleted voice was the Read aloud / voice mode voice: go back to the system voice. */
  onChosenDeleted?(): Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const [description, setDescription] = useState("");
  const [samples, setSamples] = useState("2");
  const [name, setName] = useState("");
  const [designing, setDesigning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DesignedVoiceSummary | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  if (!platform?.designVoice || !platform.listDesignedVoices) return null;
  const { voices, previews, problem, refresh } = designed;

  const design = async () => {
    const controller = new AbortController();
    abortRef.current = controller;
    setDesigning(true);
    setStatus("Designing on this Mac… the first sample includes loading the VoiceDesign model.");
    const started = Date.now();
    try {
      const result = await platform.designVoice!({ description: description.trim(), samples: Number(samples) }, { signal: controller.signal });
      if (!result.ok) {
        setStatus(result.cancelled ? "Voice design was cancelled; nothing was kept." : result.message);
        return;
      }
      setStatus(`Made ${result.preview.samples.length} sample${result.preview.samples.length === 1 ? "" : "s"} in ${((Date.now() - started) / 1000).toFixed(0)} s. Play them, name the voice and keep one.`);
      await refresh();
    } finally {
      abortRef.current = null;
      setDesigning(false);
    }
  };
  const play = async (preview: VoicePreviewSummary, sample: number) => {
    const audio = await platform.readVoicePreviewSample?.({ previewId: preview.id, sample });
    if (!audio) return;
    if (!audio.ok) {
      toast(audio.message, { variant: "warning" });
      return;
    }
    playWav(audio.audio);
  };
  const keep = async (preview: VoicePreviewSummary, sample: number) => {
    setBusy(true);
    try {
      const result = await platform.saveDesignedVoice!({ previewId: preview.id, sample, name: name.trim() });
      if (!result.ok) {
        toast(result.message, { variant: "warning" });
        return;
      }
      toast(`Kept the designed voice ${result.voice.name}.`);
      setName("");
      setStatus(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const discard = async (preview: VoicePreviewSummary) => {
    const result = await platform.discardVoicePreview?.(preview.id);
    if (result && !result.ok) toast(result.message, { variant: "warning" });
    await refresh();
  };
  const rename = async () => {
    if (!renaming) return;
    const result = await platform.renameDesignedVoice?.({ voiceId: renaming.id, name: renaming.name.trim() });
    if (result && !result.ok) toast(result.message, { variant: "warning" });
    setRenaming(null);
    await refresh();
  };
  const remove = async (voice: DesignedVoiceSummary) => {
    const result = await platform.deleteDesignedVoice?.(voice.id);
    if (result && !result.ok) toast(result.message, { variant: "warning" });
    else if (voice.id === chosenVoiceId) {
      await onChosenDeleted?.();
      toast("The deleted voice was the Read aloud and voice mode voice; the system voice is used until you choose another.");
    }
    await refresh();
  };
  const canDesign = description.trim().length > 0 && !designing;

  return (
    <SettingsSubsection
      title="Designed voices"
      description="Describe a voice in words and Orvlet makes preview samples on this Mac with the VoiceDesign model; keep the one you like as a named voice for Read aloud and voice mode. A designed voice is synthetic: no recording is used, and nothing is sent to a voice service."
    >
      <SettingsRow
        label="Describe the voice"
        description="For example: a warm, low, slow voice with a slight British accent."
        controlLayout="stacked"
        control={
          <Textarea
            value={description}
            maxLength={MAX_VOICE_DESCRIPTION_CHARS}
            rows={2}
            aria-label="Describe the voice"
            data-testid="settings-designed-voice-description"
            onChange={(event) => setDescription(event.target.value)}
          />
        }
      />
      <SettingsRow
        label="Samples"
        description="Each sample is the same sentence in a slightly different take of the voice."
        control={
          <Select value={samples} onValueChange={setSamples}>
            <SelectTrigger size="lg" className="w-28 justify-between" aria-label="Samples" data-testid="settings-designed-voice-samples">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["1", "2", "3", "4"].map((count) => (
                <SelectItem key={count} value={count}>
                  {count}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
        <span className="min-w-0 text-ui-base text-foreground-subtle" data-testid="settings-designed-voice-status">
          {status ?? "Designing takes a while: the model runs on this Mac."}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          {designing ? (
            <Button type="button" size="lg" variant="outline" data-testid="settings-designed-voice-cancel" onClick={() => abortRef.current?.abort()}>
              Cancel
            </Button>
          ) : null}
          <Button type="button" size="lg" disabled={!canDesign} data-testid="settings-designed-voice-design" onClick={() => void design()}>
            {designing ? "Designing…" : "Design voice"}
          </Button>
        </div>
      </div>
      {previews.length > 0 ? (
        <SettingsRow
          label="Name for the kept voice"
          controlLayout="wide"
          control={
            <Input
              value={name}
              maxLength={80}
              placeholder="Warm narrator"
              aria-label="Name for the kept voice"
              data-testid="settings-designed-voice-name"
              onChange={(event) => setName(event.target.value)}
            />
          }
        />
      ) : null}
      {previews.map((preview) => (
        <PreviewRows
          key={preview.id}
          preview={preview}
          name={name}
          busy={busy}
          onPlay={(sample) => void play(preview, sample)}
          onKeep={(sample) => void keep(preview, sample)}
          onDiscard={() => void discard(preview)}
        />
      ))}
      {problem ? (
        <div className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-designed-voice-problem">
          {problem}
        </div>
      ) : null}
      {(voices ?? []).map((voice) => (
        <SettingsRow
          key={voice.id}
          label={
            renaming?.id === voice.id ? (
              <Input
                value={renaming.name}
                maxLength={80}
                aria-label="New name"
                data-testid="settings-designed-voice-rename-input"
                onChange={(event) => setRenaming({ id: voice.id, name: event.target.value })}
              />
            ) : (
              <span data-testid="settings-designed-voice-row" data-voice-id={voice.id}>
                {voice.name}
              </span>
            )
          }
          description={`${voice.seconds.toFixed(1)} s · “${voice.description}”`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {renaming?.id === voice.id ? (
                <Button type="button" size="lg" disabled={renaming.name.trim().length === 0} data-testid="settings-designed-voice-rename-save" onClick={() => void rename()}>
                  Save name
                </Button>
              ) : (
                <Button type="button" size="lg" variant="outline" data-testid={`settings-designed-voice-rename-${voice.id}`} onClick={() => setRenaming({ id: voice.id, name: voice.name })}>
                  Rename
                </Button>
              )}
              <Button type="button" size="lg" variant="outline" data-testid={`settings-designed-voice-delete-${voice.id}`} onClick={() => setConfirmDelete(voice)}>
                Delete
              </Button>
            </div>
          }
        />
      ))}
      <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the designed voice {confirmDelete?.name}?</AlertDialogTitle>
            <AlertDialogDescription>Its clip is removed from this Mac. This cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="settings-designed-voice-delete-confirm"
              onClick={() => {
                const voice = confirmDelete;
                setConfirmDelete(null);
                if (voice) void remove(voice);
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
