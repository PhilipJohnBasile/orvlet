import { useEffect, useState } from "react";
import {
  AUTO_COMPACT_STRATEGIES,
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  DEFAULT_CONTEXT_HANDOFF_CHARS,
  MAX_CONTEXT_HANDOFF_CHARS,
  MIN_CONTEXT_HANDOFF_CHARS,
  normalizeContextHandoffMaxChars,
  MAX_ATTACHMENT_TOKEN_BUDGET,
  MIN_ATTACHMENT_TOKEN_BUDGET,
  normalizeAttachmentTokenBudget,
  autoCompactThresholdPercentSchema,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
  MAX_AUTO_COMPACT_THRESHOLD_PERCENT,
  MIN_AUTO_COMPACT_THRESHOLD_PERCENT,
  normalizeAutoCompactStrategy,
  normalizeAutoCompactThresholdPercent,
  type AppSettings,
  type AutoCompactStrategy,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { IdleCacheCompactionSetting } from "./IdleCacheCompactionSetting.js";

export function AutoCompactSettings() {
  const { settings, update } = useSettings();
  return (
    <>
    <AutoCompactSettingControl
      value={normalizeAutoCompactThresholdPercent(settings?.autoCompactThresholdPercent)}
      strategy={normalizeAutoCompactStrategy(settings?.autoCompactStrategy)}
      disabled={!settings}
      save={(value) => update({ autoCompactThresholdPercent: value })}
      saveStrategy={(strategy) => update({ autoCompactStrategy: strategy })}
      attachmentBudget={normalizeAttachmentTokenBudget(settings?.attachmentTokenBudget)}
      // `null` clears the budget: the settings patch schema accepts it and the stored value is removed.
      saveAttachmentBudget={(budget) => update({ attachmentTokenBudget: budget } as unknown as Partial<AppSettings>)}
    />
    <HandoffCapRow
      value={normalizeContextHandoffMaxChars(settings?.contextHandoffMaxChars)}
      stored={settings?.contextHandoffMaxChars !== undefined}
      disabled={!settings}
      save={(chars) => update({ contextHandoffMaxChars: chars } as unknown as Partial<AppSettings>)}
    />
    {/* specs/prompt-cache-idle.md */}
    <IdleCacheCompactionSetting />
    </>
  );
}

/** Hand-over cap (specs/multi-ai-chat.md, "Handoff selection"): empty restores the default. */
function HandoffCapRow({
  value,
  stored,
  disabled,
  save,
}: {
  value: number;
  stored: boolean;
  disabled: boolean;
  save: (chars: number | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState(stored ? String(value) : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(stored ? String(value) : ""), [value, stored]);
  const trimmed = draft.trim();
  const parsed = trimmed ? contextHandoffMaxCharsSchema.safeParse(Number(trimmed)) : null;
  const next = trimmed === "" ? null : parsed?.success ? parsed.data : undefined;
  const dirty = next !== undefined && next !== (stored ? value : null);
  const persist = async (chars: number | null) => {
    setSaving(true);
    setError(null);
    try {
      await save(chars);
    } catch (saveError) {
      setError(`Could not apply the handoff cap: ${getErrorMessage(saveError)}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsRow
      label="Switch handoff size (characters)"
      description={`When you change a task's AI, the new AI receives the original request and the newest whole messages that fit this many characters. Your new message is always sent in full. Empty uses ${DEFAULT_CONTEXT_HANDOFF_CHARS.toLocaleString("en-US")}.`}
      control={
        <div className="flex items-center gap-2">
          <Button type="button" disabled={disabled || saving || !dirty} onClick={() => next !== undefined && void persist(next)}>
            Save
          </Button>
          <Button type="button" variant="ghost" disabled={disabled || saving || !stored} onClick={() => void persist(null)}>
            Use default
          </Button>
        </div>
      }
      detail={
        <div className="space-y-2">
          <Input
            type="number"
            min={MIN_CONTEXT_HANDOFF_CHARS}
            max={MAX_CONTEXT_HANDOFF_CHARS}
            step={1000}
            className="w-40"
            placeholder={String(DEFAULT_CONTEXT_HANDOFF_CHARS)}
            aria-label="Switch handoff size (characters)"
            aria-invalid={next === undefined}
            data-testid="settings-context-handoff-max-chars"
            value={draft}
            disabled={disabled || saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && dirty && next !== undefined) void persist(next);
            }}
          />
          {error || next === undefined ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error ?? `Enter a whole number from ${MIN_CONTEXT_HANDOFF_CHARS} to ${MAX_CONTEXT_HANDOFF_CHARS}, or leave it empty.`}
            </p>
          ) : null}
        </div>
      }
    />
  );
}

/** Attached file budget (specs/model-context-compaction.md): empty means off. */
function AttachmentBudgetRow({
  value,
  disabled,
  save,
}: {
  value: number | undefined;
  disabled: boolean;
  save: (budget: number | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState(value === undefined ? "" : String(value));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(value === undefined ? "" : String(value)), [value]);
  const trimmed = draft.trim();
  const parsed = trimmed ? attachmentTokenBudgetSchema.safeParse(Number(trimmed)) : null;
  const next = trimmed === "" ? null : parsed?.success ? parsed.data : undefined;
  const dirty = next !== undefined && next !== (value ?? null);
  const persist = async (budget: number | null) => {
    setSaving(true);
    setError(null);
    try {
      await save(budget);
    } catch (saveError) {
      setError(`Could not apply the attached file budget: ${getErrorMessage(saveError)}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsRow
      label="Attached file budget (tokens per message)"
      description="Cuts large attached text files to fit, keeping their first and last lines and naming what was left out. Empty keeps files whole."
      control={
        <div className="flex items-center gap-2">
          <Button type="button" disabled={disabled || saving || !dirty} onClick={() => next !== undefined && void persist(next)}>
            Save
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={disabled || saving || value === undefined}
            onClick={() => void persist(null)}
          >
            Turn off
          </Button>
        </div>
      }
      detail={
        <div className="space-y-2">
          <Input
            type="number"
            min={MIN_ATTACHMENT_TOKEN_BUDGET}
            max={MAX_ATTACHMENT_TOKEN_BUDGET}
            step={100}
            className="w-40"
            placeholder="Off"
            aria-label="Attached file budget (tokens per message)"
            aria-invalid={next === undefined}
            data-testid="settings-attachment-token-budget"
            value={draft}
            disabled={disabled || saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && dirty && next !== undefined) void persist(next);
            }}
          />
          {error || next === undefined ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error ?? `Enter a whole number from ${MIN_ATTACHMENT_TOKEN_BUDGET} to ${MAX_ATTACHMENT_TOKEN_BUDGET}, or leave it empty.`}
            </p>
          ) : null}
        </div>
      }
    />
  );
}

/** Labels and descriptions of the strategies (specs/model-context-compaction.md, "Compaction strategy"). */
export const AUTO_COMPACT_STRATEGY_LABELS: Readonly<Record<AutoCompactStrategy, { label: string; description: string }>> = {
  summarize: {
    label: "Summarize",
    description: "The model summarizes older turns; the latest round stays as it is.",
  },
  "clear-tool-results": {
    label: "Clear old tool results first",
    description:
      "Old tool output is cleared first (errors and the latest results are kept); the conversation is summarized only if that is not enough.",
  },
  truncate: {
    label: "Remove older turns",
    description: "No summary request: the oldest turns are removed and a short note lists what you asked in them.",
  },
  clear: {
    label: "Keep only the current turn",
    description: "No summary request: everything before the current turn is removed and replaced by a short note.",
  },
  ask: {
    label: "Ask me",
    description:
      "Nothing is compacted automatically; a notice suggests /compact. If the model then rejects a request as too long, the conversation is still summarized.",
  },
};

/** The persisted preference stays owned by the settings service; this control keeps only a draft. */
export function AutoCompactSettingControl({
  value,
  strategy = "summarize",
  disabled = false,
  save,
  saveStrategy,
  attachmentBudget,
  saveAttachmentBudget,
}: {
  value: number;
  strategy?: AutoCompactStrategy;
  attachmentBudget?: number;
  saveAttachmentBudget?: (budget: number | null) => Promise<void>;
  disabled?: boolean;
  save: (value: number) => Promise<void>;
  saveStrategy?: (strategy: AutoCompactStrategy) => Promise<void>;
}) {
  const [draft, setDraft] = useState(String(value));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(String(value)), [value]);
  const parsed = autoCompactThresholdPercentSchema.safeParse(
    draft.trim() ? Number(draft) : undefined,
  );
  const dirty = parsed.success && parsed.data !== value;

  const persistStrategy = async (next: AutoCompactStrategy) => {
    if (!saveStrategy || next === strategy) return;
    setSaving(true);
    setError(null);
    try {
      await saveStrategy(next);
    } catch (saveError) {
      setError(`Could not apply automatic compaction preference: ${getErrorMessage(saveError)}`);
    } finally {
      setSaving(false);
    }
  };

  const persist = async (percent: number) => {
    setSaving(true);
    setError(null);
    try {
      await save(percent);
      setDraft(String(percent));
    } catch (saveError) {
      setError(`Could not apply automatic compaction preference: ${getErrorMessage(saveError)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSubsection
      title="Automatic compaction"
      description="Summarize long conversations before the model runs out of room. Lower percentages summarize earlier and may summarize more often."
    >
      {saveStrategy ? (
        <SettingsRow
          label="When the context is full"
          description={`${AUTO_COMPACT_STRATEGY_LABELS[strategy].description} Manual /compact always summarizes.`}
          control={
            <Select
              value={strategy}
              disabled={disabled || saving}
              onValueChange={(next) => void persistStrategy(normalizeAutoCompactStrategy(next))}
            >
              <SelectTrigger
                size="lg"
                className="w-full min-w-0 justify-between"
                aria-label="When the context is full"
                data-testid="settings-auto-compact-strategy"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AUTO_COMPACT_STRATEGIES.map((option) => (
                  <SelectItem key={option} value={option}>
                    {AUTO_COMPACT_STRATEGY_LABELS[option].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        label="Safe input budget used before compaction (%)"
        description="This is a percentage of the safe input budget after reserving room for output and a safety buffer, not the full context window. 100% keeps the automatic default. Saved changes apply at the next compaction check."
        control={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              disabled={disabled || saving || !dirty}
              onClick={() => parsed.success && void persist(parsed.data)}
            >
              Save
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={disabled || saving || value === DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT}
              onClick={() => void persist(DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT)}
            >
              Reset
            </Button>
          </div>
        }
        detail={
          <div className="space-y-2">
            <Input
              type="number"
              min={MIN_AUTO_COMPACT_THRESHOLD_PERCENT}
              max={MAX_AUTO_COMPACT_THRESHOLD_PERCENT}
              step={1}
              className="w-40"
              aria-label="Safe input budget used before compaction (%)"
              aria-invalid={!parsed.success}
              data-testid="settings-auto-compact-threshold"
              value={draft}
              disabled={disabled || saving}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && dirty && parsed.success) void persist(parsed.data);
              }}
            />
            {error || !parsed.success ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error ??
                  `Enter a whole number from ${MIN_AUTO_COMPACT_THRESHOLD_PERCENT} to ${MAX_AUTO_COMPACT_THRESHOLD_PERCENT}.`}
              </p>
            ) : null}
          </div>
        }
      />
      {saveAttachmentBudget ? (
        <AttachmentBudgetRow value={attachmentBudget} disabled={disabled} save={saveAttachmentBudget} />
      ) : null}
    </SettingsSubsection>
  );
}
