// Settings → Git → "Fetch remotes in the background" (specs/git-auto-fetch.md): off by default.
import { GIT_AUTO_FETCH_MINUTE_CHOICES, normalizeGitAutoFetchMinutes, type GitWorkflowSettings } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function GitAutoFetchRow({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  return (
    <SettingsRow
      label="Fetch remotes in the background"
      description="While a project is open and visible, Orvlet fetches its Git remotes at this interval so ahead and behind counts stay current. It fetches without tags, never asks for a password and tries again only at the next interval. Off by default because a fetch contacts the remote."
      control={
        <Select
          value={String(normalizeGitAutoFetchMinutes(stored.autoFetchMinutes))}
          disabled={saving}
          onValueChange={(value) =>
            void save(
              { autoFetchMinutes: Number(value) },
              Number(value) === 0 ? "Remotes are no longer fetched in the background." : `Remotes are fetched every ${value} minutes while a project is open.`,
            )
          }
        >
          <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Fetch remotes in the background" data-testid="settings-git-auto-fetch">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="0">Off</SelectItem>
            {GIT_AUTO_FETCH_MINUTE_CHOICES.map((choice) => (
              <SelectItem key={choice} value={String(choice)}>
                {`Every ${choice} minutes`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}
