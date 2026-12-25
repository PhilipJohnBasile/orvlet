/**
 * Settings → Terminal → Shell profiles (row 2486, specs/terminal-workbench.md "Shell profiles"): named shells
 * (program, arguments, extra environment) a new terminal tab can start. Stored in app settings
 * (`terminalShellProfiles`); a profile never changes the default shell.
 */
import { useMemo, useState } from "react";
import {
  TERMINAL_SHELL_PROFILES_MAX,
  terminalShellProfileSchema,
  type TerminalShellProfile,
} from "@orvlet/shared/terminal-shell-profiles";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useLocalSettingsUpdate, useSettings } from "@/hooks/useSettingService.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

interface DraftProfile {
  key: string;
  name: string;
  shell: string;
  args: string;
  env: string;
  preventSleep: boolean;
}

function toDraft(profile: TerminalShellProfile): DraftProfile {
  return {
    key: profile.id,
    name: profile.name,
    shell: profile.shell,
    args: profile.args.join("\n"),
    env: Object.entries(profile.env).map(([name, value]) => `${name}=${value}`).join("\n"),
    preventSleep: profile.preventSleep === true,
  };
}

function slug(name: string, taken: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 30) || "shell";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

/** Drafts → validated profiles, or the first problem as plain text. Pure, so it can be tested. */
export function parseShellProfileDrafts(drafts: readonly DraftProfile[]): { profiles: TerminalShellProfile[] } | { error: string } {
  const taken = new Set<string>();
  const profiles: TerminalShellProfile[] = [];
  for (const draft of drafts) {
    const env: Record<string, string> = {};
    for (const line of draft.env.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
      const at = line.indexOf("=");
      if (at <= 0) return { error: `Environment line "${line}" needs the form NAME=value.` };
      env[line.slice(0, at)] = line.slice(at + 1);
    }
    const id = slug(draft.name, taken);
    const parsed = terminalShellProfileSchema.safeParse({
      id,
      name: draft.name,
      shell: draft.shell.trim(),
      args: draft.args.split("\n").map((entry) => entry.trim()).filter(Boolean),
      env,
      ...(draft.preventSleep ? { preventSleep: true } : {}),
    });
    if (!parsed.success) return { error: `${draft.name.trim() || "A profile"}: ${parsed.error.issues[0]?.message ?? "invalid"}` };
    taken.add(id);
    profiles.push(parsed.data);
  }
  return { profiles };
}

export function TerminalShellProfilesSettings() {
  const { settings } = useSettings();
  const update = useLocalSettingsUpdate();
  const stored = settings?.terminalShellProfiles;
  const clean = useMemo(() => (stored ?? []).map(toDraft), [stored]);
  const [edits, setEdits] = useState<DraftProfile[] | null>(null);
  const drafts = edits ?? clean;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const setDrafts = (apply: (current: DraftProfile[]) => DraftProfile[]) => {
    setError(null);
    setEdits((previous) => {
      const next = apply(previous ?? clean);
      return next.length === clean.length && next.every((draft, i) => {
        const base = clean[i];
        return base && draft.key === base.key && draft.name === base.name && draft.shell === base.shell &&
          draft.args === base.args && draft.env === base.env && draft.preventSleep === base.preventSleep;
      }) ? null : next;
    });
  };

  const change = (key: string, patch: Partial<DraftProfile>) =>
    setDrafts((current) => current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)));
  const save = async () => {
    const result = parseShellProfileDrafts(drafts);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await update({ terminalShellProfiles: result.profiles });
      setEdits((current) => current === drafts ? null : current);
    } catch {
      setError("Unable to save shell profiles. Check your settings file and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSubsection
      title="Shell profiles"
      description="Named shells for new terminal tabs: a program, its arguments (one per line) and extra environment (NAME=value per line). Pick one from the arrow beside the New terminal button. The default shell is unchanged."
    >
      <div className="space-y-3 p-4" data-testid="settings-terminal-shell-profiles">
        {drafts.length === 0 ? <p className="text-ui-sm text-muted-foreground">No profiles yet.</p> : null}
        {drafts.map((draft) => (
          <div key={draft.key} className="space-y-1 rounded-md border border-border p-2">
            <div className="flex gap-2">
              <Input aria-label="Profile name" placeholder="Name" value={draft.name} onChange={(event) => change(draft.key, { name: event.target.value })} />
              <Input aria-label="Shell program" placeholder="/bin/zsh" value={draft.shell} onChange={(event) => change(draft.key, { shell: event.target.value })} />
              <Button type="button" variant="ghost" size="sm" onClick={() => setDrafts((current) => current.filter((entry) => entry.key !== draft.key))}>
                Remove
              </Button>
            </div>
            <div className="flex gap-2">
              <textarea className="min-h-12 w-full rounded-md border border-border bg-background p-1 font-mono text-ui-xs" aria-label="Arguments, one per line" placeholder="-l" value={draft.args} onChange={(event) => change(draft.key, { args: event.target.value })} />
              <textarea className="min-h-12 w-full rounded-md border border-border bg-background p-1 font-mono text-ui-xs" aria-label="Environment, NAME=value per line" placeholder="EDITOR=vim" value={draft.env} onChange={(event) => change(draft.key, { env: event.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-ui-sm">
              <input type="checkbox" checked={draft.preventSleep} onChange={(event) => change(draft.key, { preventSleep: event.target.checked })} />
              Keep the Mac awake while a tab of this profile runs
            </label>
          </div>
        ))}
        {error ? <p className="text-ui-sm text-foreground" data-testid="settings-terminal-shell-profiles-error">{error}</p> : null}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={drafts.length >= TERMINAL_SHELL_PROFILES_MAX}
            onClick={() => setDrafts((current) => [...current, { key: `new-${current.length}-${Date.now()}`, name: "", shell: "", args: "", env: "", preventSleep: false }])}
            data-testid="settings-terminal-shell-profiles-add"
          >
            Add profile
          </Button>
          <Button type="button" size="sm" disabled={!settings || saving} onClick={() => void save()} data-testid="settings-terminal-shell-profiles-save">
            Save profiles
          </Button>
        </div>
      </div>
    </SettingsSubsection>
  );
}
