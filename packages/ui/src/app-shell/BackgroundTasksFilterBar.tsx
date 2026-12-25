// Filter boxes, meaning search, empty-filter note and the Restart action of the Background tasks pane
// (rows 2769, 2776).
import { useCallback } from "react";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import type { EnvironmentWorkspaceRef } from "@orvlet/shared";
import type { BackgroundTaskItem } from "@/app-shell/backgroundTasksModel.js";
import { restartBackgroundEnvironmentRun } from "@/app-shell/backgroundTasksFilter.js";

export function BackgroundTasksFilterBar({
  value,
  onChange,
  meaningValue,
  onMeaningChange,
  onSearchByMeaning,
  searching,
  meaningStatus,
}: {
  value: string;
  onChange: (next: string) => void;
  meaningValue: string;
  onMeaningChange: (next: string) => void;
  onSearchByMeaning: () => void;
  searching: boolean;
  meaningStatus?: string;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div className="shrink-0 border-b border-border px-4 py-2">
      <input
        type="search"
        data-testid="background-tasks-filter"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={intl.formatMessage({ id: "backgroundTasks.filter.label" })}
        placeholder={intl.formatMessage({ id: "backgroundTasks.filter.placeholder" })}
        className="w-full rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground"
      />
      <div className="mt-1.5 flex items-center gap-1.5">
        <input
          type="search"
          data-testid="background-tasks-meaning"
          value={meaningValue}
          onChange={(event) => onMeaningChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onSearchByMeaning();
          }}
          aria-label={intl.formatMessage({ id: "backgroundTasks.meaning.label" })}
          placeholder={intl.formatMessage({ id: "backgroundTasks.meaning.placeholder" })}
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground"
        />
        <button
          type="button"
          data-testid="background-tasks-meaning-search"
          disabled={searching || !meaningValue.trim()}
          onClick={onSearchByMeaning}
          className="shrink-0 rounded-md border border-border px-2 py-1 text-ui-sm text-foreground disabled:opacity-50"
        >
          {intl.formatMessage({ id: searching ? "backgroundTasks.meaning.searching" : "backgroundTasks.meaning.search" })}
        </button>
      </div>
      {meaningStatus ? (
        <p data-testid="background-tasks-meaning-status" className="pt-1 text-ui-xs text-foreground-subtle">
          {meaningStatus}
        </p>
      ) : null}
    </div>
  );
}

export function BackgroundTasksNoMatch() {
  const { intl } = useOrvletIntl();
  return (
    <p data-testid="background-tasks-no-match" className="px-2 py-3 text-ui-sm text-foreground-subtle">
      {intl.formatMessage({ id: "backgroundTasks.filter.noMatches" })}
    </p>
  );
}

type Environment = {
  ref?: unknown;
  perform: (label: string, run: (service: any) => Promise<unknown>) => unknown;
};

/** Restart starts the same action or dev server again through the environment service (a new run). */
export function useBackgroundTaskRestart(environment: Environment, intl: IntlInstance) {
  return useCallback(
    (item: BackgroundTaskItem) => {
      const target = item.environment;
      const ref = environment.ref as EnvironmentWorkspaceRef | undefined;
      if (!target || !ref) return;
      void environment.perform(intl.formatMessage({ id: "backgroundTasks.restart" }, { name: item.title }), (service) =>
        restartBackgroundEnvironmentRun(service, item, ref),
      );
    },
    [environment, intl],
  );
}
