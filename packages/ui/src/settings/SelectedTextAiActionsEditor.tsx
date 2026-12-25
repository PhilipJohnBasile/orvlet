import { useEffect, useState } from "react";
import type { ModelSelection } from "@orvlet/shared";
import {
  SELECTED_TEXT_AI_ACTIONS_MAX,
  SELECTED_TEXT_AI_ACTION_NAME_MAX_CHARS,
  SELECTED_TEXT_AI_ACTION_PROMPT_MAX_CHARS,
  selectedTextAiActionsSchema,
  type SelectedTextAiAction,
} from "@orvlet/shared/selected-text-ai-actions";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

const WORKSPACE_MODEL_VALUE = "__workspace__";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export function SelectedTextAiActionsEditor() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const actions = settings?.selectedTextAiActions ?? [];
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pinned, setPinned] = useState<ModelSelection | undefined>(undefined);
  const [offered, setOffered] = useState<ReadonlyArray<{ selection: ModelSelection; label: string }>>([]);
  const services = useOptionalServices();
  useEffect(() => {
    let disposed = false;
    void services?.modelSelectionService?.getView().then(
      (view) => {
        if (disposed) return;
        setOffered(view.providers.flatMap((provider) => provider.models.map((model) => ({
          selection: { providerId: provider.providerId, modelId: model.modelId } as ModelSelection,
          label: `${provider.providerName?.trim() || provider.providerId} · ${model.modelId}`,
        }))));
      },
      () => undefined,
    );
    return () => { disposed = true; };
  }, [services]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveActions = async (next: SelectedTextAiAction[]) => {
    const parsed = selectedTextAiActionsSchema.safeParse(next);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "The selected-text actions are invalid.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await update({ selectedTextAiActions: parsed.data });
      platform?.syncAppSettings?.({ selectedTextAiActions: parsed.data });
      setName("");
      setPrompt("");
      setPinned(undefined);
      setEditingId(null);
    } catch (cause) {
      logger.warn("[settings] saving selected-text AI actions failed", {
        error: cause instanceof Error ? cause.name : "unknown",
      });
      setError("The selected-text AI actions could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const startEditing = (action: SelectedTextAiAction) => {
    setEditingId(action.id);
    setName(action.name);
    setPrompt(action.prompt);
    setPinned(action.modelSelection);
    setError(null);
  };

  const saveEditor = () => {
    const action = { id: editingId ?? globalThis.crypto.randomUUID(), name, prompt, ...(pinned ? { modelSelection: pinned } : {}) };
    const next = editingId
      ? actions.map((current) => current.id === editingId ? action : current)
      : [...actions, action];
    void saveActions(next);
  };

  const removeAction = (id: string) => {
    void saveActions(actions.filter((action) => action.id !== id));
    if (editingId === id) {
      setEditingId(null);
      setName("");
      setPrompt("");
      setPinned(undefined);
    }
  };

  return (
    <section className="grid gap-3 border-t border-border py-3" data-testid="selected-text-ai-actions">
      <div className="grid gap-1">
        <h3 className="text-ui-base font-medium text-foreground">Saved AI actions for selected text</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Each action appears in the Services menu as "Orvlet: name". It sends the selected text and saved prompt to
          the active workspace's configured model. The owning Host records the input and result in its normal model
          events. These actions cannot use tools. Orvlet shows the result first; the selection changes only when you
          choose Replace selection.
        </p>
      </div>
      {actions.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No selected-text actions are saved.</p> : null}
      <ul className="grid gap-2" aria-label="Saved selected-text AI actions">
        {actions.map((action) => (
          <li key={action.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">{action.name}</span>
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => startEditing(action)}>
                Edit
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => removeAction(action.id)}>
                Remove
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <div className="grid gap-2 rounded-md border border-border p-3">
        <label className="grid gap-1 text-ui-sm text-foreground">
          Action name
          <Input
            value={name}
            maxLength={SELECTED_TEXT_AI_ACTION_NAME_MAX_CHARS}
            onChange={(event) => setName(event.target.value)}
            placeholder="Rewrite clearly"
            data-testid="selected-text-ai-action-name"
          />
        </label>
        <label className="grid gap-1 text-ui-sm text-foreground">
          Prompt
          <Textarea
            value={prompt}
            maxLength={SELECTED_TEXT_AI_ACTION_PROMPT_MAX_CHARS}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Rewrite the selected text clearly while preserving its meaning."
            rows={4}
            data-testid="selected-text-ai-action-prompt"
          />
        </label>
        <div className="grid gap-1 text-ui-sm text-foreground">
          <span>Model for this action</span>
          <Select
            value={pinned ? `${pinned.providerId}\u0000${pinned.modelId}` : WORKSPACE_MODEL_VALUE}
            onValueChange={(value) => {
              if (value === WORKSPACE_MODEL_VALUE) {
                setPinned(undefined);
                return;
              }
              const found = offered.find((entry) => `${entry.selection.providerId}\u0000${entry.selection.modelId}` === value);
              setPinned(found?.selection);
            }}
          >
            <SelectTrigger
              className="w-full"
              aria-label="Model for this action"
              data-testid="selected-text-ai-action-model"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={WORKSPACE_MODEL_VALUE}>Use the workspace's model</SelectItem>
              {pinned && !offered.some((entry) => entry.selection.providerId === pinned.providerId && entry.selection.modelId === pinned.modelId) ? (
                <SelectItem value={`${pinned.providerId}\u0000${pinned.modelId}`}>
                  {pinned.modelId} (not available)
                </SelectItem>
              ) : null}
              {offered.map((entry) => (
                <SelectItem key={`${entry.selection.providerId}\u0000${entry.selection.modelId}`} value={`${entry.selection.providerId}\u0000${entry.selection.modelId}`}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-ui-xs text-foreground-subtle">Applies only when this action runs; the chat model is not changed.</span>
        </div>
        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2">
          {editingId ? (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { setEditingId(null); setName(""); setPrompt(""); setPinned(undefined); setError(null); }}>
              Cancel edit
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={saving || (!editingId && actions.length >= SELECTED_TEXT_AI_ACTIONS_MAX)}
            onClick={saveEditor}
          >
            {editingId ? "Save action" : "Add action"}
          </Button>
        </div>
      </div>
    </section>
  );
}
