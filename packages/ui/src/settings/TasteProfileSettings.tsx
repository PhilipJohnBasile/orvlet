// Settings → Personalization → Coding taste (rows 3091 and 3092, specs/taste-profile.md): the preferences learned on
// this Mac from the user's accept, reject and edit decisions. Inspect, edit, disable or delete each one, add your own,
// pause or reset the profile, see which preferences were applied to which session, and move the profile to another
// machine through a file with a review step before anything is changed. Local settings only.
import { useMemo, useState } from "react";
import {
  applyTasteImport,
  exportTasteProfile,
  parseTasteImport,
  previewTasteImport,
  resolveTastePreferences,
  type TasteExport,
  type TasteImportChoice,
  type TasteProfileSettings,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useExperimentalWorkspaceTools, useSettings } from "@/hooks/useSettingService.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

const KIND_LABEL = { new: "New", same: "Already the same", conflict: "Different from yours", "new-own": "New own preference", "own-exists": "You already have this" } as const;

export function TasteProfileSettings() {
  return useExperimentalWorkspaceTools() ? <TasteProfileEditor /> : null;
}

function TasteProfileEditor() {
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const profile: TasteProfileSettings = settings?.tasteProfile ?? {};
  const preferences = useMemo(() => resolveTastePreferences(profile), [profile]);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [importText, setImportText] = useState("");
  const [incoming, setIncoming] = useState<TasteExport | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, TasteImportChoice>>({});
  const changes = useMemo(() => (incoming ? previewTasteImport(profile, incoming) : []), [incoming, profile]);

  const save = async (next: TasteProfileSettings | undefined, message: string) => {
    try {
      await update({ tasteProfile: next ?? {} });
      toast(message);
    } catch (error) {
      toast(getErrorMessage(error), { variant: "warning" });
    }
  };
  const setOverride = (id: string, override: { text?: string; disabled?: boolean } | null) => {
    const overrides = { ...profile.overrides };
    if (override) overrides[id] = override;
    else delete overrides[id];
    return { ...profile, overrides };
  };

  const exportProfile = async () => {
    const text = `${JSON.stringify(exportTasteProfile(profile, new Date()), null, 2)}\n`;
    const result = await platform.saveFile?.({ data: new TextEncoder().encode(text).buffer as ArrayBuffer, suggestedName: "orvlet-taste-profile.json" });
    if (!result) toast("Saving a file is not available here.", { variant: "warning" });
    else if (result.success) toast("Exported the taste profile (preferences and counts only, no code).");
  };
  const review = (text: string) => {
    const parsed = parseTasteImport(text);
    if (!parsed.ok) {
      setIncoming(null);
      setImportError(parsed.message);
      return;
    }
    setImportError(null);
    setIncoming(parsed.profile);
    setChoices({});
  };

  return (
    <SettingsSubsection title="Coding taste">
      <div data-testid="taste-profile-settings" className="space-y-2">
      <p className="text-ui-caption text-foreground-subtle">
        Orvlet learns your style from the code you accept, reject or edit, on this Mac only. It keeps counts, never the code, and adds the
        preferences below to every new task. Nothing is uploaded.
      </p>
      <SwitchRow
        label="Pause learning and applying"
        description="While paused nothing new is learned and nothing is added to new tasks. The learned preferences are kept."
        checked={profile.paused === true}
        onChange={(paused) => void save({ ...profile, paused }, paused ? "Taste profile paused." : "Taste profile resumed.")}
        testId="taste-paused"
      />
      <p className="text-ui-caption text-foreground-subtle" data-testid="taste-summary">
        {profile.signals ?? 0} decisions learned from · {preferences.filter((entry) => entry.enabled).length} preferences active
        {profile.paused ? " (paused)" : ""}
      </p>
      <ul className="space-y-1" data-testid="taste-preferences">
        {preferences.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1" data-testid="taste-preference" data-preference-id={entry.id}>
            {editing?.id === entry.id ? (
              <>
                <Input className="min-w-0 flex-1" value={editing.text} onChange={(event) => setEditing({ id: entry.id, text: event.target.value })} data-testid="taste-edit-input" />
                <Button size="sm" onClick={() => {
                  if (entry.source === "user") void save({ ...profile, userPreferences: profile.userPreferences?.map((own) => (own.id === entry.id ? { ...own, text: editing.text.trim() } : own)) }, "Preference saved.");
                  else void save(setOverride(entry.id, { ...profile.overrides?.[entry.id], text: editing.text.trim() }), "Preference saved.");
                  setEditing(null);
                }} data-testid="taste-edit-save">Save</Button>
              </>
            ) : (
              <>
                <span className={`min-w-0 flex-1 text-ui-base ${entry.enabled ? "" : "line-through opacity-60"}`}>{entry.text}</span>
                <span className="text-ui-caption text-foreground-subtle">{entry.source === "user" ? "yours" : entry.source === "edited" ? `edited · ${entry.weight} decisions` : `learned · ${entry.weight} decisions`}</span>
                <Button size="sm" variant="ghost" onClick={() => setEditing({ id: entry.id, text: entry.text })} data-testid="taste-edit">Edit</Button>
                <Button size="sm" variant="ghost" onClick={() => {
                  if (entry.source === "user") void save({ ...profile, userPreferences: profile.userPreferences?.map((own) => (own.id === entry.id ? { ...own, disabled: entry.enabled } : own)) }, entry.enabled ? "Preference turned off." : "Preference turned on.");
                  else void save(setOverride(entry.id, { ...profile.overrides?.[entry.id], disabled: entry.enabled }), entry.enabled ? "Preference turned off." : "Preference turned on.");
                }} data-testid="taste-toggle">{entry.enabled ? "Turn off" : "Turn on"}</Button>
                <Button size="sm" variant="ghost" onClick={() => {
                  if (entry.source === "user") void save({ ...profile, userPreferences: profile.userPreferences?.filter((own) => own.id !== entry.id) }, "Preference deleted.");
                  else {
                    const counters = { ...profile.counters };
                    delete counters[entry.id];
                    void save({ ...setOverride(entry.id, null), counters }, "Preference deleted; it can be learned again from new decisions.");
                  }
                }} data-testid="taste-delete">Delete</Button>
              </>
            )}
          </li>
        ))}
        {preferences.length === 0 ? <li className="text-ui-caption text-foreground-subtle">Nothing learned yet. Approve, reject or edit a few code changes and preferences appear here.</li> : null}
      </ul>
      <div className="flex gap-2">
        <Input value={draft} placeholder="Add a preference of your own" onChange={(event) => setDraft(event.target.value)} data-testid="taste-add-input" />
        <Button size="sm" disabled={!draft.trim()} onClick={() => {
          const id = `user-${Date.now().toString(36)}`;
          void save({ ...profile, userPreferences: [...(profile.userPreferences ?? []), { id, text: draft.trim() }] }, "Preference added.");
          setDraft("");
        }} data-testid="taste-add">Add</Button>
      </div>
      {profile.applications?.length ? (
        <div data-testid="taste-applications">
          <span className="block text-ui-base text-foreground-subtle">Applied to recent tasks</span>
          <ul className="text-ui-caption text-foreground-subtle">
            {profile.applications.slice(0, 5).map((application) => (
              <li key={application.sessionId} data-testid="taste-application">
                {new Date(application.at).toLocaleString()} · {application.sessionId.slice(0, 16)}… · {application.preferenceIds.length} preferences: {application.preferenceIds.join(", ")}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void exportProfile()} data-testid="taste-export">Export profile…</Button>
        <Button size="sm" variant="outline" onClick={async () => {
          if (await confirm({ title: "Reset the taste profile?", description: "This forgets everything learned and every preference you added or edited here. Your other settings are not touched.", confirmLabel: "Reset", confirmVariant: "destructive" })) {
            await save(profile.paused ? { paused: true } : {}, "Taste profile reset.");
          }
        }} data-testid="taste-reset">Reset profile…</Button>
      </div>
      <div className="space-y-1" data-testid="taste-import">
        <span className="block text-ui-base">Import a profile</span>
        <input type="file" accept="application/json,.json" data-testid="taste-import-file" onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void file.text().then((text) => { setImportText(text); review(text); });
        }} />
        <Textarea rows={3} value={importText} placeholder="…or paste an exported profile here" onChange={(event) => setImportText(event.target.value)} data-testid="taste-import-text" />
        <Button size="sm" variant="outline" disabled={!importText.trim()} onClick={() => review(importText)} data-testid="taste-import-review">Review import</Button>
        {importError ? <p className="text-ui-sm text-destructive" role="alert" data-testid="taste-import-error">{importError}</p> : null}
        {incoming ? (
          <div className="space-y-1 rounded-md border border-border p-2" data-testid="taste-import-review-panel">
            <p className="text-ui-caption text-foreground-subtle">Nothing changes until you apply. Choose what to take from the file.</p>
            {changes.length === 0 ? <p className="text-ui-base">The file holds no preferences.</p> : null}
            {changes.map((change) => (
              <div key={change.id} className="flex flex-wrap items-center gap-2" data-testid="taste-import-change" data-change-kind={change.kind}>
                <span className="text-ui-caption text-foreground-subtle">{KIND_LABEL[change.kind]}</span>
                <span className="min-w-0 flex-1 text-ui-base">
                  {change.mine ? <>Yours: {change.mine} → </> : null}File: {change.theirs}
                </span>
                {change.kind === "same" || change.kind === "own-exists" ? null : (
                  <Select
                    value={choices[change.id] ?? "skip"}
                    onValueChange={(value) => setChoices({ ...choices, [change.id]: value as TasteImportChoice })}
                  >
                    <SelectTrigger
                      size="sm"
                      className="h-7 text-ui-sm"
                      aria-label={`Import choice for ${change.theirs}`}
                      data-testid="taste-import-choice"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="skip">Leave out</SelectItem>
                      <SelectItem value="theirs">Take from file</SelectItem>
                      {change.kind === "conflict" ? <SelectItem value="mine">Keep mine</SelectItem> : null}
                    </SelectContent>
                  </Select>
                )}
              </div>
            ))}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => {
                void save(applyTasteImport(profile, incoming, choices, new Date()), "Imported the chosen preferences.");
                setIncoming(null);
                setImportText("");
              }} data-testid="taste-import-apply">Apply chosen</Button>
              <Button size="sm" variant="ghost" onClick={() => setIncoming(null)}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </div>
      </div>
    </SettingsSubsection>
  );
}
