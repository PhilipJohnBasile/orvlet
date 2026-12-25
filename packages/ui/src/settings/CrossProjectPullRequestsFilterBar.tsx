// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Filter bar for Settings → Git → Pull requests across projects (specs/saved-filter-views.md).
import { ChevronDownIcon } from "lucide-react";
import {
  normalizePullRequestFilterState,
  type PullRequestFilterInvolvement,
  type PullRequestFilterSort,
  type PullRequestFilterState,
} from "@orvlet/shared/saved-views";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Input } from "@/components/ui/input.js";
import type { CrossProjectProjectRef } from "@/settings/crossProjectPullRequests.js";

const INVOLVEMENT_LABELS: Record<PullRequestFilterInvolvement, string> = {
  all: "All involvement",
  authored: "Authored by me",
  reviewing: "Requesting my review",
  assigned: "Assigned to me",
};

const SORT_LABELS: Record<PullRequestFilterSort, string> = {
  project: "Sort: Project",
  updated: "Sort: Updated",
  number: "Sort: Number",
};

export interface CrossProjectPullRequestsFilterBarProps {
  projects: readonly CrossProjectProjectRef[];
  filters: PullRequestFilterState;
  onFiltersChange: (next: PullRequestFilterState) => void;
}

export function CrossProjectPullRequestsFilterBar({
  projects,
  filters,
  onFiltersChange,
}: CrossProjectPullRequestsFilterBarProps) {
  const toggleProjectKey = (projectKey: string) => {
    const exists = filters.projectKeys.includes(projectKey);
    const nextKeys = exists
      ? filters.projectKeys.filter((key) => key !== projectKey)
      : [...filters.projectKeys, projectKey];
    onFiltersChange(normalizePullRequestFilterState({ ...filters, projectKeys: nextKeys }));
  };

  const projectScopeLabel =
    filters.projectKeys.length === 0
      ? "All projects"
      : filters.projectKeys.length === 1
        ? (projects.find((project) => project.key === filters.projectKeys[0])?.label ?? "1 project")
        : `${filters.projectKeys.length} projects`;

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2">
      <div className="min-w-44 flex-1">
        <Input
          size="sm"
          aria-label="Filter pull requests"
          placeholder="Filter by title, #number, or author…"
          value={filters.query}
          data-testid="cross-project-pr-query"
          onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
        />
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="cross-project-pr-project-filter"
          >
            <span className="max-w-32 truncate">{projectScopeLabel}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => onFiltersChange({ ...filters, projectKeys: [] })}>
            All projects
          </DropdownMenuItem>
          {projects.length > 0 ? <DropdownMenuSeparator /> : null}
          {projects.map((project) => (
            <DropdownMenuCheckboxItem
              key={project.key}
              checked={filters.projectKeys.includes(project.key)}
              onCheckedChange={() => toggleProjectKey(project.key)}
            >
              {project.label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="cross-project-pr-involvement-filter"
          >
            <span>{INVOLVEMENT_LABELS[filters.involvement]}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {(Object.keys(INVOLVEMENT_LABELS) as PullRequestFilterInvolvement[]).map((value) => (
            <DropdownMenuItem
              key={value}
              data-testid={`cross-project-pr-involvement-${value}`}
              onSelect={() => onFiltersChange({ ...filters, involvement: value })}
            >
              {INVOLVEMENT_LABELS[value]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="cross-project-pr-sort-filter"
          >
            <span>{SORT_LABELS[filters.sort]}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {(Object.keys(SORT_LABELS) as PullRequestFilterSort[]).map((value) => (
            <DropdownMenuItem
              key={value}
              data-testid={`cross-project-pr-sort-${value}`}
              onSelect={() => onFiltersChange({ ...filters, sort: value })}
            >
              {SORT_LABELS[value]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
