// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Header and filter controls for the Unified Issues Hub with Saved Filter Views (specs/saved-filter-views.md).
import { useEffect, useState } from "react";
import { ChevronDownIcon, Link2Icon, PlusIcon, RefreshCwIcon } from "lucide-react";
import type { IssueListScope, IssueListState, IssueTrackerKind } from "@orvlet/shared/unified-issues";
import {
  normalizeIssueFilterState,
  type IssueFilterSort,
  type IssueFilterState,
} from "@orvlet/shared/saved-views";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control.js";
import {
  ISSUE_SAVED_VIEWS_CONFIG,
  SavedViewsMenu,
  type SavedViewsStorageLike,
} from "@/saved-views/index.js";
import { issueTrackerLabel } from "./issuePresentation.js";

const STATE_OPTIONS: readonly SegmentedControlOption<IssueListState>[] = [
  { value: "open", label: "Open", testId: "issues-filter-open" },
  { value: "closed", label: "Closed", testId: "issues-filter-closed" },
  { value: "all", label: "All", testId: "issues-filter-all" },
];

const SORT_LABELS: Record<IssueFilterSort, string> = {
  updated: "Sort: Updated",
  created: "Sort: Created",
};

function parseLabelsInput(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export interface IssuesFiltersBarProps {
  filters: IssueFilterState;
  availableTrackers: readonly IssueTrackerKind[];
  availableScopes: readonly IssueListScope[];
  writableScopeCount: number;
  loading: boolean;
  onFiltersChange: (next: IssueFilterState) => void;
  onToggleCreate: () => void;
  onToggleBindings?: () => void;
  bindingsOpen?: boolean;
  onRefresh: () => void;
  savedViewsStorage?: SavedViewsStorageLike | null;
  onDeleteSavedView?: () => void;
}

export function IssuesFiltersBar({
  filters,
  availableTrackers,
  availableScopes,
  writableScopeCount,
  loading,
  onFiltersChange,
  onToggleCreate,
  onToggleBindings,
  bindingsOpen = false,
  onRefresh,
  savedViewsStorage,
  onDeleteSavedView,
}: IssuesFiltersBarProps) {
  const uniqueScopes = [...new Set(availableScopes.map((item) => item.scope))];
  const [labelsDraft, setLabelsDraft] = useState(() => filters.labels.join(", "));
  const normalizedLabelsKey = filters.labels.join("\0");

  useEffect(() => {
    const parsedDraft = normalizeIssueFilterState({ labels: parseLabelsInput(labelsDraft) }).labels;
    if (parsedDraft.join("\0") !== normalizedLabelsKey) {
      setLabelsDraft(filters.labels.join(", "));
    }
    // Sync external filter updates (saved view apply / reset) without interrupting typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedLabelsKey]);

  return (
    <header className="flex flex-col gap-2 border-b border-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-ui-lg font-semibold text-foreground">Issues</h1>
        <div className="min-w-44 flex-1">
          <Input
            aria-label="Search issues"
            placeholder="Search issues…"
            value={filters.query}
            data-testid="issues-search-input"
            onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
          />
        </div>
        <SegmentedControl
          label="Issue state"
          value={filters.state}
          options={STATE_OPTIONS}
          onValueChange={(state) => onFiltersChange({ ...filters, state })}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="default" variant="outline" data-testid="issues-tracker-filter">
              <span>
                {filters.tracker === "all" ? "All trackers" : issueTrackerLabel(filters.tracker)}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onFiltersChange({ ...filters, tracker: "all" })}>
              All trackers
            </DropdownMenuItem>
            {availableTrackers.map((kind) => (
              <DropdownMenuItem
                key={kind}
                onSelect={() => onFiltersChange({ ...filters, tracker: kind })}
              >
                {issueTrackerLabel(kind)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <SavedViewsMenu
          config={ISSUE_SAVED_VIEWS_CONFIG}
          filters={filters}
          onApply={onFiltersChange}
          {...(savedViewsStorage !== undefined ? { storage: savedViewsStorage } : {})}
          {...(onDeleteSavedView ? { onDeletePersist: onDeleteSavedView } : {})}
        />
        {onToggleBindings ? (
          <Button
            type="button"
            size="default"
            variant={bindingsOpen ? "secondary" : "outline"}
            aria-pressed={bindingsOpen}
            data-testid="issues-bindings-toggle"
            onClick={onToggleBindings}
          >
            <Link2Icon aria-hidden="true" className="size-3.5" />
            <span>Bindings</span>
          </Button>
        ) : null}
        <Button
          type="button"
          size="default"
          variant="outline"
          disabled={writableScopeCount === 0}
          data-testid="issues-new-button"
          title={
            writableScopeCount === 0
              ? "No writable issue tracker scope is available."
              : "Create a new issue"
          }
          onClick={onToggleCreate}
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          <span>New issue</span>
        </Button>
        <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label="Refresh issues"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCwIcon aria-hidden="true" className="size-4" />
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="sm" variant="outline" data-testid="issues-scope-filter">
              <span className="max-w-44 truncate">{filters.scope || "All scopes"}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => onFiltersChange({ ...filters, scope: "" })}>
              All scopes
            </DropdownMenuItem>
            {uniqueScopes.map((scope) => (
              <DropdownMenuItem
                key={scope}
                onSelect={() => onFiltersChange({ ...filters, scope })}
              >
                {scope}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="w-40">
          <Input
            size="sm"
            aria-label="Filter by labels"
            placeholder="Labels (comma-separated)…"
            value={labelsDraft}
            data-testid="issues-labels-input"
            onChange={(event) => {
              const raw = event.target.value;
              setLabelsDraft(raw);
              onFiltersChange({
                ...filters,
                labels: normalizeIssueFilterState({ labels: parseLabelsInput(raw) }).labels,
              });
            }}
          />
        </div>
        <div className="w-36">
          <Input
            size="sm"
            aria-label="Filter by assignee"
            placeholder="Assignee…"
            value={filters.assignee}
            data-testid="issues-assignee-input"
            onChange={(event) => onFiltersChange({ ...filters, assignee: event.target.value })}
          />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="sm" variant="outline" data-testid="issues-sort-filter">
              <span>{SORT_LABELS[filters.sort]}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {(Object.keys(SORT_LABELS) as IssueFilterSort[]).map((sort) => (
              <DropdownMenuItem
                key={sort}
                data-testid={`issues-sort-${sort}`}
                onSelect={() => onFiltersChange({ ...filters, sort })}
              >
                {SORT_LABELS[sort]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
