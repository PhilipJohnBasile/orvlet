// The New terminal button, with an arrow menu of the user's shell profiles when there are any (row 2486).
import { ChevronDown, Plus } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useSettings } from "@/hooks/useSettingService.js";

export function TerminalNewTabMenu(props: { onCreate: (shellProfileId?: string) => void }) {
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const profiles = settings?.terminalShellProfiles ?? [];
  const label = intl.formatMessage({ id: "terminal.new" });
  return (
    <div className="flex items-center" data-testid="terminal-new-tab">
      <Button type="button" size="icon-md" variant="ghost" onClick={() => props.onCreate()} title={label} aria-label={label}>
        <Plus className="h-4 w-4" />
      </Button>
      {profiles.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-md" variant="ghost" className="-ml-1 w-5" aria-label={intl.formatMessage({ id: "terminal.newWithProfile" })} data-testid="terminal-new-tab-profiles">
              <ChevronDown className="h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {profiles.map((profile) => (
              <DropdownMenuItem key={profile.id} onSelect={() => props.onCreate(profile.id)} data-testid={`terminal-new-tab-profile-${profile.id}`}>
                {profile.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
