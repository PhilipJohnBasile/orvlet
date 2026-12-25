import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Copy } from "lucide-react";
import {
  TID_WORKFLOW_DETAIL,
  TID_WORKFLOW_DETAIL_TAB,
  type OrvletSavedWorkflowEntry,
  type OrvletSavedWorkflowMeta,
  type OrvletSavedWorkflowRun,
  type OrvletWorkflowsGetResult,
} from "@orvlet/shared";
import type { IOrvletAgentService, OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import { SETTINGS_FRAME_CONTENT_CLASSNAME } from "@/settings/SettingsPageParts.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import {
  argsDeclarationToRows,
  rowsToArgsDeclaration,
  type SavedWorkflowArgRow,
  type SavedWorkflowArgRowError,
} from "@/settings/saved-workflows/savedWorkflowArgsForm.js";
import { SavedWorkflowArtifactChips } from "@/settings/saved-workflows/SavedWorkflowArtifactChips.js";
import { SavedWorkflowDetailHeader } from "@/settings/saved-workflows/SavedWorkflowDetailHeader.js";
import {
  SavedWorkflowMetaForm,
  type SavedWorkflowMetaDraft,
} from "@/settings/saved-workflows/SavedWorkflowMetaForm.js";
import { SavedWorkflowScriptSection } from "@/settings/saved-workflows/SavedWorkflowScriptSection.js";
import { SavedWorkflowVisualTab } from "@/settings/saved-workflows/visual-editor/SavedWorkflowVisualTab.js";
import { SavedWorkflowVersionsPanel } from "@/settings/saved-workflows/visual-editor/SavedWorkflowVersionsPanel.js";
import {
  SavedWorkflowRunHistory,
  type SavedWorkflowRunProject,
} from "@/settings/saved-workflows/SavedWorkflowRunHistoryPanel.js";

type DetailTab = "definition" | "visual" | "versions" | "history";

type DetailLoad =
  | { status: "loading" }
  | { status: "ready"; detail: Extract<OrvletWorkflowsGetResult, { ok: true }> }
  | { status: "failed"; reason: string };

type MetaDraft = SavedWorkflowMetaDraft;

function draftFromMeta(meta: OrvletSavedWorkflowMeta): MetaDraft {
  return {
    description: meta.description,
    whenToUse: meta.whenToUse ?? "",
    rows: argsDeclarationToRows(meta.args),
  };
}

let rowKeySeq = 0;

interface SavedWorkflowDetailViewProps {
  /** Project Archive workspace target; the entire archive `{ scope: "global" }` (get/updateMeta and direct communication). */
  target: OrvletAgentSavedWorkflowTarget;
  agentService: IOrvletAgentService;
  name: string;
  /** Breadcrumb: Automations › <Project name> › <Job name> — the project level. */
  projectLabel: string;
  entry: OrvletSavedWorkflowEntry | undefined;
  runs: readonly OrvletSavedWorkflowRun[];
  now: number;
  busy: boolean;
  canOpenRun: boolean;
  onBack: () => void;
  onRun: () => void;
  onRevise: () => void;
  onCopyPath: () => void;
  /** Activity area action: project archive "Upgrade to the whole" (AI summary) / all posts tagged "move to the project"…"; it appears only on entry. */
  onMove?: () => void;
  onDelete: () => void;
  onOpenRun: (run: OrvletSavedWorkflowRun) => void;
  /** Products chip → `workflow-artifact` tab; if the chip is absent, the tab is read-only. */
  onOpenArtifact?: (run: OrvletSavedWorkflowRun, artifactId: string) => void;
  onMetaSaved: () => void;
  /** The input is the run history; each row renders the project column (for global workflows, the project comes from the history). */
  resolveRunProject?: (run: OrvletSavedWorkflowRun) => SavedWorkflowRunProject | null;
  /** The actual reference window is held by the list layer (the same state), and the detail page is only responsible for attaching it to the tree. */
  launchDialog: ReactNode;
}

/**
 * Workflow detail page: same layout as the scheduled task edit page:
 * breadcrumb shell, title, upper-right actions, section labels = inline editable data + read-only script; "run history" = logs, etc.
 */
export function SavedWorkflowDetailView({
  target,
  agentService,
  name,
  projectLabel,
  entry,
  runs,
  now,
  busy,
  canOpenRun,
  onBack,
  onRun,
  onRevise,
  onCopyPath,
  onMove,
  onDelete,
  onOpenRun,
  onOpenArtifact,
  onMetaSaved,
  resolveRunProject,
  launchDialog,
}: SavedWorkflowDetailViewProps) {
  const { intl } = useOrvletIntl();
  const [tab, setTab] = useState<DetailTab>("definition");
  const [loadState, setLoadState] = useState<DetailLoad>({ status: "loading" });
  const [draft, setDraft] = useState<MetaDraft | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, SavedWorkflowArgRowError>>({});
  const [descriptionError, setDescriptionError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadState({ status: "loading" });
    agentService
      .getSavedWorkflow({ ...target, name })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setLoadState({ status: "failed", reason: result.reason });
          return;
        }
        setLoadState({ status: "ready", detail: result });
        setDraft(draftFromMeta(result.meta));
        setRowErrors({});
        setDescriptionError(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[SavedWorkflows] Read workflow failure", { name, error: message });
        setLoadState({ status: "failed", reason: message });
      });
    return () => {
      cancelled = true;
    };
  }, [agentService, name, reloadSeq, target]);

  const detail = loadState.status === "ready" ? loadState.detail : null;
  const reloadAfterWrite = useCallback(() => {
    setReloadSeq((current) => current + 1);
    onMetaSaved();
  }, [onMetaSaved]);
  const baseline = useMemo(() => (detail ? draftFromMeta(detail.meta) : null), [detail]);
  const dirty = useMemo(() => {
    if (!draft || !baseline) return false;
    return JSON.stringify(draft) !== JSON.stringify(baseline);
  }, [baseline, draft]);

  const updateDraft = useCallback((patch: Partial<MetaDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);
  const updateRow = useCallback((key: string, patch: Partial<SavedWorkflowArgRow>) => {
    setDraft((current) =>
      current
        ? {
            ...current,
            rows: current.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)),
          }
        : current,
    );
    setRowErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);
  const addRow = useCallback(() => {
    rowKeySeq += 1;
    setDraft((current) =>
      current
        ? {
            ...current,
            rows: [
              ...current.rows,
              {
                key: `new:${rowKeySeq}`,
                name: "",
                type: "string",
                required: false,
                defaultText: "",
                description: "",
              },
            ],
          }
        : current,
    );
  }, []);
  const removeRow = useCallback((key: string) => {
    setDraft((current) =>
      current ? { ...current, rows: current.rows.filter((row) => row.key !== key) } : current,
    );
  }, []);
  const discard = useCallback(() => {
    if (baseline) setDraft(baseline);
    setRowErrors({});
    setDescriptionError(false);
  }, [baseline]);

  const save = useCallback(async () => {
    if (!draft) return;
    const description = draft.description.trim();
    const collected = rowsToArgsDeclaration(draft.rows);
    const descriptionMissing = description.length === 0;
    setDescriptionError(descriptionMissing);
    if (!collected.ok) setRowErrors(collected.errors);
    if (descriptionMissing || !collected.ok) return;
    const whenToUse = draft.whenToUse.trim();
    const meta: OrvletSavedWorkflowMeta = {
      description,
      ...(whenToUse.length === 0 ? {} : { whenToUse }),
      ...(collected.args === undefined ? {} : { args: collected.args }),
    };
    setSaving(true);
    try {
      const result = await agentService.updateSavedWorkflowMeta({ ...target, name, meta });
      if (!result.ok) {
        toast(
          intl.formatMessage(
            { id: "workflows.hub.detail.meta.saveFailed" },
            { reason: intl.formatMessage({ id: `workflows.hub.reason.${result.reason}` }) },
          ),
        );
        return;
      }
      toast(intl.formatMessage({ id: "workflows.hub.detail.meta.saved" }));
      setReloadSeq((current) => current + 1);
      onMetaSaved();
    } catch (error) {
      toast(
        intl.formatMessage(
          { id: "workflows.hub.detail.meta.saveFailed" },
          { reason: error instanceof Error ? error.message : String(error) },
        ),
      );
    } finally {
      setSaving(false);
    }
  }, [agentService, draft, intl, name, onMetaSaved, target]);

  // "Latest artifacts": the artifacts of the last completed run.
  // Deliberately not the last run: a failed run often delivers nothing, which
  // would hide the existing delivery for a while. The service returns runs
  // sorted by updatedAt descending, so take the first match.
  const latestArtifactRun = useMemo(
    () => runs.find((run) => run.status === "completed" && (run.artifacts?.length ?? 0) > 0),
    [runs],
  );

  const path = detail?.path ?? entry?.path ?? "";
  const description = detail?.meta.description ?? entry?.description ?? "";

  return (
    <div
      data-testid={TID_WORKFLOW_DETAIL}
      className={cn(SETTINGS_FRAME_CONTENT_CLASSNAME, "flex flex-col gap-6")}
    >
      <SettingsBreadcrumbReporter
        items={[{ label: projectLabel }, { label: name }]}
        onSectionSelect={onBack}
      />

      <SavedWorkflowDetailHeader
        name={name}
        description={description}
        entry={entry}
        busy={busy}
        onRun={onRun}
        onRevise={onRevise}
        onCopyPath={onCopyPath}
        onMove={onMove}
        onDelete={onDelete}
      />

      {/* ⚠ The term “product” here is a script `artifact.*` Delivered to the user’s output, not the upper layer of the script’s return value. */}
      {latestArtifactRun?.artifacts === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2" data-testid="workflow-detail-artifacts">
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "workflows.hub.artifacts.latest" })}
          </span>
          <SavedWorkflowArtifactChips
            artifacts={latestArtifactRun.artifacts}
            size="md"
            {...(onOpenArtifact === undefined || !latestArtifactRun.parentSessionId
              ? {}
              : {
                  onOpenArtifact: (artifactId: string) =>
                    onOpenArtifact(latestArtifactRun, artifactId),
                })}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div data-testid={TID_WORKFLOW_DETAIL_TAB}>
          <SettingsSegmentedTabs
            value={tab}
            items={[
              {
                value: "definition",
                label: intl.formatMessage({ id: "workflows.hub.detail.tab.definition" }),
              },
              {
                value: "visual",
                label: intl.formatMessage({ id: "visualWorkflow.tab" }),
              },
              {
                value: "versions",
                label: intl.formatMessage({ id: "visualWorkflow.versions.tab" }),
              },
              {
                value: "history",
                label:
                  `${intl.formatMessage({ id: "workflows.hub.detail.tab.history" })} ${runs.length > 0 ? runs.length : ""}`.trim(),
              },
            ]}
            onValueChange={setTab}
          />
        </div>
        {path ? (
          <div className="flex min-w-0 items-center gap-1 text-foreground-subtle">
            <span className="min-w-0 truncate font-mono text-ui-sm" title={path}>
              {path}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={intl.formatMessage({ id: "workflows.hub.detail.copyPath" })}
              onClick={onCopyPath}
            >
              <Copy className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </div>

      {tab === "history" ? (
        <SavedWorkflowRunHistory
          runs={runs}
          now={now}
          canOpenRun={canOpenRun}
          onOpenRun={onOpenRun}
          onOpenArtifact={onOpenArtifact}
          resolveRunProject={resolveRunProject}
        />
      ) : tab === "versions" ? (
        <SavedWorkflowVersionsPanel
          agentService={agentService}
          target={target}
          name={name}
          currentSha256={detail?.sha256}
          reloadSeq={reloadSeq}
          onRestored={reloadAfterWrite}
        />
      ) : tab === "visual" && detail !== null ? (
        <SavedWorkflowVisualTab
          agentService={agentService}
          target={target}
          name={name}
          detail={detail}
          onSaved={reloadAfterWrite}
        />
      ) : loadState.status === "loading" ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner className="size-5" />
        </div>
      ) : loadState.status === "failed" ? (
        <p className="text-ui-base text-destructive">
          {loadState.reason === "not_found"
            ? intl.formatMessage({ id: "workflows.hub.detail.notFound" })
            : intl.formatMessage(
                { id: "workflows.hub.detail.loadError" },
                {
                  reason:
                    loadState.reason === "invalid_name" ||
                    loadState.reason === "parse_error" ||
                    loadState.reason === "read_error"
                      ? intl.formatMessage({ id: `workflows.hub.reason.${loadState.reason}` })
                      : loadState.reason,
                },
              )}
        </p>
      ) : detail && draft ? (
        <>
          <SavedWorkflowMetaForm
            draft={draft}
            rowErrors={rowErrors}
            descriptionError={descriptionError}
            dirty={dirty}
            saving={saving}
            onDescriptionChange={(value) => {
              setDescriptionError(false);
              updateDraft({ description: value });
            }}
            onWhenToUseChange={(value) => updateDraft({ whenToUse: value })}
            onRowChange={updateRow}
            onRowAdd={addRow}
            onRowRemove={removeRow}
            onDiscard={discard}
            onSave={() => void save()}
          />

          <SavedWorkflowScriptSection name={name} script={detail.script} />
        </>
      ) : null}
      {launchDialog}
    </div>
  );
}
