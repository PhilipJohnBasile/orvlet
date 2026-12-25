// Settings → Agent behavior → Magic keywords (specs/magic-keywords.md). The list is stored in app
// settings (`magicKeywords`); a keyword changes a message's model and reasoning effort, or adds a
// visible instruction to it.
import { useEffect, useMemo, useState } from "react";
import { nanoid } from "nanoid";
import { formatModelDisplayName } from "@orvlet/shared";
import {
  MAGIC_KEYWORDS_MAX,
  SUGGESTED_MAGIC_KEYWORDS,
  describeReasoningLevel,
  validateMagicKeywords,
  type MagicKeyword,
} from "@orvlet/shared/magic-keywords";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { Switch } from "@/components/ui/switch.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

interface DraftRow {
  id: string;
  word: string;
  reasoningLevel: string;
  model: string;
  instruction: string;
}

const BASE_LEVELS = ["low", "medium", "high", "max"];

function toRow(keyword: MagicKeyword): DraftRow {
  return {
    id: keyword.id,
    word: keyword.word,
    reasoningLevel: keyword.reasoningLevel ?? "",
    model: keyword.model ? `${keyword.model.providerId}\u0000${keyword.model.modelId}` : "",
    instruction: keyword.instruction ?? "",
  };
}

function toKeyword(row: DraftRow): Record<string, unknown> {
  const [providerId, modelId] = row.model ? row.model.split("\u0000") : [];
  return {
    id: row.id,
    word: row.word.trim(),
    ...(row.reasoningLevel ? { reasoningLevel: row.reasoningLevel } : {}),
    ...(providerId && modelId ? { model: { providerId, modelId } } : {}),
    ...(row.instruction.trim() ? { instruction: row.instruction.trim() } : {}),
  };
}

export function MagicKeywordsSettings() {
  const { settings, update } = useSettings();
  const services = useOptionalServices();
  const modelRead = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const stored = settings?.magicKeywords;
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => setRows((stored ?? []).map(toRow)), [stored]);

  const models = useMemo(
    () =>
      (view?.providers ?? []).flatMap((provider) =>
        provider.models
          .filter((model) => model.config.enabled !== false)
          .map((model) => ({
            value: `${provider.providerId}\u0000${model.modelId}`,
            label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
            levels:
              (model.config as { optionSpecs?: { reasoningLevel?: { values?: readonly string[] } | null } | null })
                .optionSpecs?.reasoningLevel?.values ?? [],
          })),
      ),
    [view],
  );
  const levels = useMemo(
    () => [...new Set([...BASE_LEVELS, ...models.flatMap((model) => model.levels)])].filter((level) => level !== "default"),
    [models],
  );
  const dirty = JSON.stringify(rows.map(toKeyword)) !== JSON.stringify((stored ?? []).map((keyword) => toKeyword(toRow(keyword))));

  const change = (id: string, patch: Partial<DraftRow>) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const save = async () => {
    const checked = validateMagicKeywords(rows.map(toKeyword));
    if (!checked.ok) {
      toast(checked.message, { variant: "warning" });
      return;
    }
    setSaving(true);
    try {
      await update({ magicKeywords: checked.keywords });
      toast("Magic keywords saved.");
    } catch (error) {
      toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  const addSuggested = () =>
    setRows((current) => {
      const words = new Set(current.map((row) => row.word.trim().toLowerCase()));
      const added = SUGGESTED_MAGIC_KEYWORDS.filter((keyword) => !words.has(keyword.word.toLowerCase())).map((keyword) =>
        toRow({ ...keyword, id: nanoid(10) }),
      );
      return [...current, ...added].slice(0, MAGIC_KEYWORDS_MAX);
    });

  return (
    <SettingsSubsection
      title="Magic keywords"
      description="A keyword in a message changes that message's reasoning effort or model, or adds an instruction to it (for example orchestrate: run the work with parallel subagents). The composer shows a chip before you send; the instruction appears in the message, and a keyword never changes permissions."
    >
      <SettingsRow
        label="Apply reasoning levels from keywords"
        description="On: a keyword such as ultrathink raises the reasoning effort of the message that contains it. Off: keywords keep their model and instruction effects but never change reasoning effort."
        control={
          <Switch
            checked={settings?.magicKeywordsReasoning !== false}
            disabled={!settings}
            aria-label="Apply reasoning levels from keywords"
            data-testid="settings-magic-keywords-reasoning"
            onCheckedChange={(enabled) => void update({ magicKeywordsReasoning: enabled })}
          />
        }
      />
      <div className="space-y-2 p-4" data-testid="settings-magic-keywords">
        {rows.length === 0 ? <p className="text-ui-sm text-muted-foreground">No keywords yet.</p> : null}
        {rows.map((row) => (
          <div key={row.id} className="flex flex-wrap items-center gap-2">
            <Input
              className="w-40"
              aria-label="Keyword"
              placeholder="ultrathink"
              value={row.word}
              onChange={(event) => change(row.id, { word: event.target.value })}
            />
            <Select value={toSelectValue(row.reasoningLevel)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return change(row.id, { reasoningLevel: nextValue }); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Reasoning effort for ${row.word || "keyword"}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>Keep reasoning</SelectItem>
              {levels.map((level) => (
                <SelectItem value={level} key={level}>
                  {describeReasoningLevel(level)}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
            <Select value={toSelectValue(row.model)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return change(row.id, { model: nextValue }); }}>
<SelectTrigger size="sm" className="h-7 max-w-64 text-ui-sm" aria-label={`Model for ${row.word || "keyword"}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>Keep model</SelectItem>
              {models.map((model) => (
                <SelectItem value={model.value} key={model.value}>
                  {model.label}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
            <Input
              className="min-w-64 flex-1"
              aria-label={`Instruction for ${row.word || "keyword"}`}
              placeholder="Instruction added to the message (optional)"
              maxLength={1000}
              value={row.instruction}
              onChange={(event) => change(row.id, { instruction: event.target.value })}
            />
            <Button variant="ghost" size="sm" onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}>
              Remove
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            variant="outline"
            size="sm"
            disabled={rows.length >= MAGIC_KEYWORDS_MAX}
            onClick={() =>
              setRows((current) => [...current, { id: nanoid(10), word: "", reasoningLevel: "", model: "", instruction: "" }])
            }
          >
            Add keyword
          </Button>
          <Button variant="outline" size="sm" onClick={addSuggested}>
            Add suggested keywords
          </Button>
          <Button size="sm" disabled={!dirty || saving} onClick={() => void save()} data-testid="settings-magic-keywords-save">
            Save
          </Button>
        </div>
      </div>
    </SettingsSubsection>
  );
}
