/**
 * Settings → Voice → Local speech output guards (specs/local-speech-output-guards-row-2024.md):
 * calibrated silence/stop thresholds, the redraw bounds, and which bracketed delivery controls may
 * reach the local model. The guard runs in Main after `orvlet speech` returns its WAV.
 */
import { useEffect, useState } from "react";
import { SPEECH_OUTPUT_GUARD_DEFAULTS, speechDeliveryControlSchema, type AppSettings } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type Save = (patch: Partial<AppSettings>) => Promise<void>;

interface NumberField {
  label: string;
  description: string;
  setting: keyof AppSettings;
  fallback: number;
  min: number;
  max: number;
  step: number;
  testId: string;
  unit: string;
}

const NUMBER_FIELDS: NumberField[] = [
  {
    label: "Silence threshold",
    description: "Frame loudness at or below this is silence. Speech in a quiet room is usually −45 to −30 dBFS.",
    setting: "speechOutputSilenceDbfs",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.silenceDbfs,
    min: -90,
    max: -6,
    step: 1,
    testId: "settings-speech-guard-silence-dbfs",
    unit: "dBFS",
  },
  {
    label: "Minimum silence",
    description: "A trailing silence at least this long means the reply ended in silence and is rendered again.",
    setting: "speechOutputSilenceMs",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.silenceMs,
    min: 50,
    max: 5_000,
    step: 50,
    testId: "settings-speech-guard-silence-ms",
    unit: "ms",
  },
  {
    label: "Short-reply ratio",
    description: "Voiced time below this share of the time the text should take is a short reply. 0.3 means under a third.",
    setting: "speechOutputShortReplyRatio",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.shortReplyRatio,
    min: 0.1,
    max: 1,
    step: 0.05,
    testId: "settings-speech-guard-short-ratio",
    unit: "×",
  },
  {
    label: "Pitch-register jump",
    description: "A difference this large between the start and end of a reply, or from the last accepted take of the same voice, triggers a redraw.",
    setting: "speechOutputPitchJumpSemitones",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.pitchJumpSemitones,
    min: 1,
    max: 24,
    step: 1,
    testId: "settings-speech-guard-pitch-semintones",
    unit: "semitones",
  },
  {
    label: "Maximum redraws",
    description: "The whole reply is rendered again at most this many times. 0 accepts the first take whatever the guard measured.",
    setting: "speechOutputMaxRedraws",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.maxRedraws,
    min: 0,
    max: 5,
    step: 1,
    testId: "settings-speech-guard-max-redraws",
    unit: "redraws",
  },
  {
    label: "Redraw time budget",
    description: "No redraw starts once the first render and its redraws have used this much wall-clock time. The model load counts.",
    setting: "speechOutputRedrawBudgetMs",
    fallback: SPEECH_OUTPUT_GUARD_DEFAULTS.redrawBudgetMs,
    min: 500,
    max: 60_000,
    step: 500,
    testId: "settings-speech-guard-budget-ms",
    unit: "ms",
  },
];

function GuardNumberRow({ field, value, disabled, save }: { field: NumberField; value: number | undefined; disabled: boolean; save: Save }) {
  const current = value ?? field.fallback;
  const [draft, setDraft] = useState(String(current));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(String(current)), [current]);
  const commit = () => {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed) || parsed < field.min || parsed > field.max) {
      setError(`Enter a number from ${field.min} to ${field.max} ${field.unit}.`);
      return;
    }
    setError(null);
    if (parsed !== value) void save({ [field.setting]: parsed } as Partial<AppSettings>);
  };
  return (
    <SettingsRow
      label={field.label}
      description={field.description}
      control={
        <div className="flex items-center gap-2">
          <Input
            type="number"
            min={field.min}
            max={field.max}
            step={field.step}
            className="w-28"
            aria-label={field.label}
            aria-invalid={error ? true : undefined}
            disabled={disabled}
            data-testid={field.testId}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
            }}
          />
          <span className="text-ui-base text-foreground-subtle">{field.unit}</span>
        </div>
      }
      detail={error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : undefined}
    />
  );
}

/** Comma-separated controls; only well-formed bracketed control names are stored. */
export function parseAllowedControls(text: string): { controls: string[]; invalid: string[] } {
  const controls: string[] = [];
  const invalid: string[] = [];
  for (const entry of text.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (speechDeliveryControlSchema.safeParse(trimmed).success) controls.push(trimmed.toLowerCase().replace(/\s+/gu, " "));
    else invalid.push(trimmed);
  }
  return { controls: [...new Set(controls)], invalid };
}

function AllowedControlsRow({ controls, disabled, save }: { controls: string[]; disabled: boolean; save: Save }) {
  const current = controls.join(", ");
  const [draft, setDraft] = useState(current);
  const [invalid, setInvalid] = useState<string[]>([]);
  useEffect(() => setDraft(current), [current]);
  const commit = () => {
    const parsed = parseAllowedControls(draft);
    setInvalid(parsed.invalid);
    if (parsed.invalid.length > 0) return;
    if (parsed.controls.join(",") !== controls.join(",")) void save({ speechOutputAllowedControls: parsed.controls });
  };
  return (
    <SettingsRow
      label="Allowed delivery controls"
      description="Bracketed controls that may stay in the text sent to the model, separated by commas, for example: whispers, softly. Every other [control] is removed and reported. Empty means none."
      controlLayout="stacked"
      control={
        <Input
          className="w-full"
          aria-label="Allowed delivery controls"
          placeholder="none"
          disabled={disabled}
          data-testid="settings-speech-guard-controls"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      }
      detail={
        invalid.length > 0 ? (
          <p role="alert" className="text-ui-sm text-destructive">
            Not a control name: {invalid.join(", ")}. Use lower-case words, digits, spaces, dashes or underscores.
          </p>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">Removed controls are listed with each render, never spoken.</p>
        )
      }
    />
  );
}

export function SpeechOutputGuardsSubsection({ settings, save }: { settings: Partial<AppSettings>; save: Save }) {
  const enabled = settings.speechOutputGuardsEnabled === true;
  return (
    <SettingsSubsection
      title="Speech output guards"
      description="Checks each local render before it is played: a silent take is stopped, and a reply that ended in silence, came out much shorter than its text or jumped pitch register is rendered again within the limits below. Every stop and redraw has a reason in the render result."
    >
      <SwitchRow
        label="Guard local speech output"
        description="Runs on this Mac after `orvlet speech` returns its WAV. Off by default; the engine and neural routes are not changed."
        checked={enabled}
        testId="settings-speech-guard-enabled"
        onChange={(checked) => save({ speechOutputGuardsEnabled: checked })}
      />
      {NUMBER_FIELDS.map((field) => (
        <GuardNumberRow
          key={field.setting}
          field={field}
          value={settings[field.setting] as number | undefined}
          disabled={!enabled}
          save={save}
        />
      ))}
      <AllowedControlsRow
        controls={settings.speechOutputAllowedControls ?? []}
        disabled={!enabled}
        save={save}
      />
    </SettingsSubsection>
  );
}
