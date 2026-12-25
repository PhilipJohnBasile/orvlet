// Settings → Advanced (specs/ui-redesign.md, row P0-3): one flat, searchable page of the expert features. Each row is one
// line that opens the existing control, which keeps working as before;
import { useMemo, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { setPendingSettingsSection, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import { SettingsSearchInput } from "@/settings/SettingsSearchInput.js";

export interface AdvancedRow {
  section: SettingsSectionId;
  title: string;
  description: string;
}

export const ADVANCED_ROWS: readonly AdvancedRow[] = [
  { section: "engineApi", title: "Engine API", description: "Serve local models to other apps on this Mac." },
  { section: "shareSetup", title: "Share my setup", description: "Export a reviewed copy of your setup for a teammate." },
  { section: "agentBehavior", title: "Agent behavior", description: "Default agent, keywords, stream rules and prompt templates." },
  { section: "auditLog", title: "Audit log", description: "The record of approvals and tool runs." },
  { section: "experimental", title: "Experimental", description: "Opt-in features that are still changing." },
  { section: "hooks", title: "Hooks", description: "Run your own commands on agent events." },
  { section: "appCli", title: "App CLI", description: "Install and manage the command-line tool." },
  { section: "sidecars", title: "Sidecars", description: "Helper processes that run next to the app." },
  { section: "diagnostics", title: "Diagnostics", description: "Check the runtime and collect a support bundle." },
  { section: "learnedShortcuts", title: "Learned shortcuts", description: "Requests Orvlet can replay without the model." },
];

export function filterAdvancedRows(query: string): AdvancedRow[] {
  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return ADVANCED_ROWS.filter((row) => tokens.every((token) => `${row.title} ${row.description}`.toLowerCase().includes(token)));
}

export function AdvancedSection() {
  const [query, setQuery] = useState("");
  const rows = useMemo(() => filterAdvancedRows(query), [query]);
  // Row P6-1 stacks these sections on the same page, so a row first scrolls to the section that is
  // already rendered; sections not stacked inline open via pending navigation.
  const open = (section: SettingsSectionId) => {
    const target = document.querySelector(`[data-settings-page-section="${section}"]`);
    if (target) {
      target.scrollIntoView({ block: "start" });
      return;
    }
    setPendingSettingsSection(section);
  };

  return (
    <div className="space-y-3" data-testid="settings-advanced">
      <SettingsSearchInput
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onClear={() => setQuery("")}
        placeholder="Search advanced settings"
        aria-label="Search advanced settings"
        data-testid="settings-advanced-search"
      />
      <ul className="divide-y divide-border border-y border-border">
        {rows.map((row) => (
          <li key={row.section} data-testid={`settings-advanced-row-${row.section}`}>
            <button
              type="button"
              onClick={() => open(row.section)}
              data-testid={`settings-advanced-open-${row.section}`}
              className="flex w-full items-center gap-3 py-2.5 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-ui-base text-foreground">{row.title}</span>
                <span className="block text-ui-sm text-foreground-subtle">{row.description}</span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
            </button>
          </li>
        ))}
        {rows.length === 0 ? <li className="py-4 text-ui-base text-foreground-subtle">No advanced setting matches.</li> : null}
      </ul>
    </div>
  );
}
