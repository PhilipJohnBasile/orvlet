import type { AppUsageAttributionRow, AppUsageCostDriver, AppUsageSnapshot } from "@orvlet/shared";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import { useEffect, useState } from "react";
import { useOptionalSettingsSnapshot, useOptionalSettingsUpdate } from "@/hooks/useSettingService.js";
import { Button } from "@/components/ui/button.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { readComposerRecent, setComposerRecentModelSelection } from "@/lib/composerRecent.js";
import { formatCompactTokenUsage } from "@/settings/usage-stats/usageStatsUiParts.js";
import { cheaperReasoningLevel } from "@/settings/usage-stats/maxEffortRemedy.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

type TableKey = "skills" | "subagents" | "plugins" | "mcpServers" | "loops";
const TABLES: readonly TableKey[] = ["skills", "subagents", "plugins", "mcpServers", "loops"];

function formatLastRun(at: number | null): string {
  if (at === null) return "--";
  return new Date(at).toISOString().slice(0, 16).replace("T", " ");
}

/** One-click cheaper setting for the next task (row 2782): dynamic workflows off, with Undo; only this component reads settings. */
function WorkflowsRemedy() {
  const off = useOptionalSettingsSnapshot()?.dynamicWorkflowsEnabled === false;
  const update = useOptionalSettingsUpdate();
  const [applied, setApplied] = useState<"applied" | "undone" | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const consistent = applied === (off ? "applied" : "undone");
  useEffect(() => {
    if (!consistent) setApplied(null);
  }, [consistent, applied]);
  useEffect(() => setFailed(false), [off]);
  const change = async () => {
    setSaving(true);
    setFailed(false);
    setApplied(null);
    try {
      await update({ dynamicWorkflowsEnabled: off });
      setApplied(off ? "undone" : "applied");
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <span className="ml-2 inline-flex gap-2" data-usage-remedy="workflows">
      {off === true ? (
        <Button size="xs" variant="ghost" data-testid="usage-remedy-undo" disabled={saving} onClick={() => void change()}>
          Undo: turn dynamic workflows back on
        </Button>
      ) : (
        <Button size="xs" variant="ghost" data-testid="usage-remedy-apply" disabled={saving} onClick={() => void change()}>
          Turn off dynamic workflows for the next task
        </Button>
      )}
      {failed ? <span role="alert">Unable to save this workflow setting. Please try again.</span> : null}
      {consistent ? <span className="text-foreground-subtle">{applied === "applied" ? "The next task starts without them." : "Restored."}</span> : null}
    </span>
  );
}

/**
 * One-click cheaper reasoning level for the next task in this project, with Undo (row 2782). It
 * rewrites the workspace's remembered new-task choice; the composer reads that when it opens.
 */
function MaxEffortRemedy() {
  const services = useOptionalServices();
  const workspacePath = useOptionalTabStore((state) => state.activeWorkspacePath);
  const workspaceIdentity = useOptionalTabStore((state) => state.activeWorkspaceIdentity);
  const modelView = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const [undo, setUndo] = useState<ModelSelection | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const recent = workspacePath ? readComposerRecent(workspacePath, workspaceIdentity ?? undefined) : null;
  const selection = recent?.modelSelection;
  const levels =
    modelView.state.status === "ready" && selection
      ? (modelView.state.view.providers
          .find((provider) => provider.providerId === selection.providerId)
          ?.models.find((model) => model.modelId === selection.modelId)?.config.optionSpecs.reasoningLevel
          .values ?? [])
      : [];
  const cheaper = cheaperReasoningLevel(levels, selection?.options?.reasoningLevel);
  const apply = () => {
    if (!workspacePath || !selection || !cheaper) return;
    const next = { ...selection, options: { reasoningLevel: cheaper } };
    if (!setComposerRecentModelSelection(workspacePath, next, workspaceIdentity ?? undefined)) return;
    setUndo(selection);
    setApplied(cheaper);
  };
  const restore = () => {
    if (!workspacePath || !undo) return;
    if (!setComposerRecentModelSelection(workspacePath, undo, workspaceIdentity ?? undefined)) return;
    setUndo(null);
    setApplied(null);
  };
  if (!workspacePath) return null;
  if (undo) {
    return (
      <span className="ml-2 inline-flex gap-2" data-usage-remedy="max-effort">
        <Button size="xs" variant="ghost" data-testid="usage-remedy-max-effort-undo" onClick={restore}>
          Undo: restore {undo.options?.reasoningLevel ?? "the previous choice"}
        </Button>
        <span className="text-foreground-subtle">
          The next task in this project starts at {applied}.
        </span>
      </span>
    );
  }
  if (!cheaper) return null;
  return (
    <span className="ml-2 inline-flex gap-2" data-usage-remedy="max-effort">
      <Button size="xs" variant="ghost" data-testid="usage-remedy-max-effort-apply" onClick={apply}>
        Use {cheaper} for the next task
      </Button>
    </span>
  );
}

/**
 * Usage of the chosen range by skill, subagent, plugin, MCP server and scheduled loop, plus flagged
 * cost drivers (specs/model-cost-and-budgets.md "Usage attribution"). Hosts from earlier builds send
 * no attribution and the section is not shown.
 */
export function AppUsageAttributionSection({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useOrvletIntl();
  const attribution = snapshot.attribution;
  if (!attribution) return null;
  const flagged = attribution.costDrivers.filter((driver) => driver.flagged);
  const rowClass = "flex min-w-0 items-center gap-3 py-1.5 text-ui-sm";
  const driverText = (driver: AppUsageCostDriver): string =>
    intl.formatMessage(
      { id: `settings.usage.attribution.driver.${driver.kind}` },
      {
        count: driver.count,
        tokens: formatCompactTokenUsage(locale, driver.tokens),
        detail: driver.detail.join(", "),
      },
    );
  const renderRows = (rows: AppUsageAttributionRow[]) =>
    rows.map((row) => (
      <div key={row.name} className={rowClass}>
        <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={row.name}>
          {row.name}
        </span>
        <span className="w-16 shrink-0 text-right tabular-nums text-foreground-subtle">
          {intl.formatMessage({ id: "settings.usage.attribution.runs" }, { runs: row.runs })}
        </span>
        <span className="w-24 shrink-0 text-right tabular-nums text-foreground">
          {intl.formatMessage(
            { id: "settings.usage.cost.tokens" },
            { tokens: formatCompactTokenUsage(locale, row.tokens) },
          )}
        </span>
        <span className="w-28 shrink-0 text-right tabular-nums text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.usage.attribution.perRun" },
            { tokens: formatCompactTokenUsage(locale, row.tokensPerRun) },
          )}
        </span>
        <span className="w-32 shrink-0 text-right tabular-nums text-foreground-subtle">
          {formatLastRun(row.lastRunAt)}
        </span>
      </div>
    ));
  return (
    <section className="space-y-4 rounded-xl bg-surface p-4" data-usage-attribution-section="">
      <div className="text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: "settings.usage.attribution.title" })}
      </div>
      {flagged.length > 0 ? (
        <ul className="space-y-1" data-usage-cost-drivers="">
          {flagged.map((driver) => (
            <li key={driver.kind} className="text-ui-sm text-foreground" data-usage-cost-driver={driver.kind}>
              {driverText(driver)}
              {driver.kind === "workflows" ? <WorkflowsRemedy /> : null}
              {driver.kind === "max-effort" ? <MaxEffortRemedy /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {TABLES.map((key) => {
        const rows = attribution[key];
        if (rows.length === 0) return null;
        return (
          <div key={key} data-usage-attribution-table={key}>
            <div className="mb-1 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: `settings.usage.attribution.${key}` })}
            </div>
            <div className="divide-y divide-border">{renderRows(rows)}</div>
          </div>
        );
      })}
      <p className="text-ui-sm text-foreground-subtlest">
        {intl.formatMessage({ id: "settings.usage.attribution.footnote" })}
      </p>
    </section>
  );
}
