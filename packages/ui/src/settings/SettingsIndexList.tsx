/**
 * The Settings A–Z index (specs/feature-discoverability.md): every settings section with the
 * home the new layout gives it, filterable, one click from its section. A finder only — the
 * row model is pure (lib/settingsIndex.ts) and selection navigates through the page's own
 * section switching, so no setting gains a second copy or owner here.
 */
import { useMemo, useRef, useState } from "react";
import { ChevronRightIcon, SearchIcon, XIcon } from "lucide-react";
import { Input } from "@/components/ui/input.js";
import {
  buildSettingsIndexRows,
  filterSettingsIndexRows,
  groupSettingsIndexRows,
  type SettingsIndexSection,
} from "@/lib/settingsIndex.js";
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

export function SettingsIndexList({
  sections,
  onSelect,
}: {
  sections: readonly SettingsIndexSection[];
  onSelect: (sectionId: SettingsSectionId) => void;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rows = useMemo(() => buildSettingsIndexRows(sections), [sections]);
  const visible = useMemo(() => filterSettingsIndexRows(rows, query), [rows, query]);
  // Groups by where each setting lives (page or surface), sentence-case headings, hairline rows (council round 2).
  const groups = useMemo(() => groupSettingsIndexRows(visible), [visible]);
  return (
    <div className="space-y-6" data-testid="settings-index">
      <div className="sticky top-0 z-10 -mx-1 space-y-2 bg-background/95 px-1 pb-2 pt-1 backdrop-blur-md">
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-foreground-subtle" aria-hidden />
          <Input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="Find a setting…"
            aria-label="Find a setting"
            data-testid="settings-index-search"
            className="h-9 pl-8 pr-8 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              data-testid="settings-index-clear"
              className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-foreground-subtle hover:bg-hover hover:text-foreground"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <XIcon className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
          <p className="tabular-nums" data-testid="settings-index-count">
            {query.trim()
              ? `${visible.length} of ${rows.length} ${rows.length === 1 ? "section" : "sections"}`
              : `${visible.length} ${visible.length === 1 ? "section" : "sections"} across ${groups.length} ${groups.length === 1 ? "group" : "groups"}`}
          </p>
          {!query.trim() && sections.some((section) => section.id === "localModels") ? (
            <button
              type="button"
              data-testid="settings-index-models-link"
              onClick={() => onSelect("localModels")}
              className="rounded-sm font-medium text-brand underline-offset-2 hover:underline"
            >
              Models &amp; providers →
            </button>
          ) : null}
        </div>
      </div>
      {visible.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">No setting matches “{query}”.</p>
      ) : (
        groups.map((group) => {
          const groupRows = group.rows;
          return (
          <section key={group.id} aria-label={group.label} data-settings-index-group={group.id} className="space-y-2.5 pt-1 first:pt-0">
            <h3 className="text-ui-lg font-medium text-foreground">{group.label}</h3>
            <ul className="divide-y divide-border border-y border-border empty:hidden">
              {groupRows.map((row) => {
                const displayTitle =
                  row.title.trim().toLowerCase() === group.label.trim().toLowerCase() && row.home.note
                    ? row.home.note
                    : row.title;
                return (
                <li key={row.sectionId}>
                  <button
                    type="button"
                    data-testid={`settings-index-row-${row.sectionId}`}
                    title={row.home.note}
                    onClick={() => onSelect(row.sectionId)}
                    className="group -mx-2 flex w-[calc(100%+1rem)] min-w-0 items-center justify-between gap-4 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{displayTitle}</span>
                    <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle transition-colors group-hover:text-foreground" aria-hidden />
                  </button>
                </li>
                );
              })}
            </ul>
          </section>
          );
        })
      )}
    </div>
  );
}
