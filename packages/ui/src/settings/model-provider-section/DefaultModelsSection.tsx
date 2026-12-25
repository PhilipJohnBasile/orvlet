import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import {
  SETTINGS_FIRST_LOAD_DEADLINE_MS,
  SettingsLoadTimeoutError,
  startSettingsLoadDeadline,
} from "@/lib/settingsLoadDeadline.js";
import { completeNewModelSelection, type ModelRoleDefaultsView } from "@orvlet/provider";
import type { IModelSelectionService, ModelSelectionView } from "@orvlet/services";
import {
  formatModelDisplayName,
  formatProviderDisplayName,
  ORVLET_AGENT_PROVIDER,
  type ModelSelection,
} from "@orvlet/shared";
import type { ModelRole } from "@orvlet/shared/model-selection";
import {
  ModelConfigSelect,
  type ModelSelectFooterAction,
  type ModelSelectGroup,
} from "@/ModelConfigSelect.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  buildRegistryModelSelectGroups,
  resolveModelDisplayName,
} from "@/lib/modelSelectionGroups.js";
import { encodeCustomModelValue, decodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import { ApprovalReviewerSettings } from "@/settings/ApprovalReviewerSettings.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { PredictiveRoutingSettings } from "./PredictiveRoutingSettings.js";
import { VisibleModelsSettings } from "./VisibleModelsSettings.js";
import {
  FolderModelsSettings,
  ModelCycleListSettings,
  type FolderModelsWorkspace,
} from "./ScopedModelsSettings.js";

const SAME_AS_CHAT_VALUE = "same-as-chat";
const SAME_AS_CHAT_LABEL = "Same as the chat model";
const NEVER_LOCKED = () => false;

export const MODEL_ROLE_COPY: Readonly<Record<ModelRole, { label: string; description: string }>> =
  {
    subagent: {
      label: "Subagents",
      description:
        "Subagents that do not name their own model. A model chosen for one subagent in Subagents settings still wins.",
    },
    compaction: {
      label: "Context compaction",
      description:
        "Summarizes earlier conversation when the context fills up. Pick a model whose context window is at least as large as your chat model's.",
    },
    title: {
      label: "Title generation",
      description: "Names new tasks. A small, fast model is enough.",
    },
    workflowActor: {
      label: "Workflow actors",
      description:
        "Agents started by a dynamic workflow when the workflow does not choose a model.",
    },
    approvalReviewer: {
      label: "Approval reviewer",
      description:
        "Reviews approval requests when the approval reviewer below is on. A model on this Mac works.",
    },
    sourceControlWriter: {
      label: "Source-control writer",
      description:
        "Writes commit messages and pull request titles and descriptions the Git pane generates, following your commit and pull request instructions.",
    },
  };

/** Picker value for a role; the chat-model choice is its own value so it can be selected again. */
export function roleDefaultPickerValue(entry: ModelRoleDefaultsView["roles"][number]): string {
  return entry.status === "available" && entry.selection
    ? encodeCustomModelValue(entry.selection.providerId, entry.selection.modelId)
    : SAME_AS_CHAT_VALUE;
}

/** Converts a picker value to the selection stored for a role, completing the reasoning level. */
export function roleDefaultSelectionFromPicker(
  value: string,
  view: Pick<ModelSelectionView, "providers">,
): ModelSelection | null | undefined {
  if (value === SAME_AS_CHAT_VALUE) return null;
  const decoded = decodeCustomModelValue(value);
  if (!decoded?.modelName) return undefined;
  return completeNewModelSelection(view, {
    providerId: decoded.providerId,
    modelId: decoded.modelName,
  });
}

export function RoleDefaultRow({
  entry,
  modelGroups,
  modelSelectionView,
  pending,
  onChange,
}: {
  entry: ModelRoleDefaultsView["roles"][number];
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView: ModelSelectionView | null;
  pending: boolean;
  onChange: (role: ModelRole, selection: ModelSelection | null) => void;
}) {
  const copy = MODEL_ROLE_COPY[entry.role];
  const value = roleDefaultPickerValue(entry);
  const triggerLabel =
    value === SAME_AS_CHAT_VALUE
      ? SAME_AS_CHAT_LABEL
      : (resolveModelDisplayName(modelGroups, value) ?? entry.selection?.modelId ?? value);
  const handleValueChange = useCallback(
    (next: string) => {
      if (next === value || !modelSelectionView) return;
      const selection = roleDefaultSelectionFromPicker(next, modelSelectionView);
      if (selection === undefined) return;
      onChange(entry.role, selection);
    },
    [entry.role, modelSelectionView, onChange, value],
  );
  const footerActions = useMemo<ModelSelectFooterAction[]>(
    () => [
      {
        key: `role-default:${entry.role}:same-as-chat`,
        label: SAME_AS_CHAT_LABEL,
        selected: value === SAME_AS_CHAT_VALUE,
        onSelect: () => handleValueChange(SAME_AS_CHAT_VALUE),
      },
    ],
    [entry.role, handleValueChange, value],
  );
  const missing = entry.status === "missing" && entry.selection;
  return (
    <SettingsRow
      label={copy.label}
      description={copy.description}
      controlLayout="wide"
      detail={
        missing ? (
          <p
            className="text-ui-caption text-destructive"
            data-testid={`role-default-missing-${entry.role}`}
            title={`${entry.selection!.providerId}/${entry.selection!.modelId}`}
          >
            {`${formatProviderDisplayName(entry.selection!.providerId)} · ${formatModelDisplayName(entry.selection!.modelId)} is missing. The chat model is used until you choose another model.`}
          </p>
        ) : null
      }
      control={
        <span data-testid={`role-default-${entry.role}`} className="inline-flex min-w-0">
          <ModelConfigSelect
            modelGroups={modelGroups}
            normalizedValue={value}
            triggerLabel={triggerLabel}
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={NEVER_LOCKED}
            onValueChange={handleValueChange}
            footerActions={footerActions}
            contentSide="bottom"
            contentAlign="end"
            focusSelectorOnClose={null}
            labelVisibilityClassName="inline-flex min-w-0"
            triggerClassName="h-8 w-fit max-w-64 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
            triggerLabelClassName="inline-flex min-w-0 truncate text-left"
            disabled={pending || !modelSelectionView}
          />
        </span>
      }
    />
  );
}

function useRoleDefaults(
  service: IModelSelectionService | null | undefined,
  refreshKey: unknown,
): {
  view: ModelRoleDefaultsView | null;
  error: string | null;
  setView: (view: ModelRoleDefaultsView) => void;
  retry: () => void;
} {
  const [view, setView] = useState<ModelRoleDefaultsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryVersion, retry] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (!service) {
      // Without a model selection service the section can never load; say so instead of "Loading".
      setError("Default models are not available until the local Host is connected.");
      return;
    }
    let cancelled = false;
    let settled = false;
    service.getRoleDefaults().then(
      (next) => {
        settled = true;
        if (cancelled) return;
        setView(next);
        setError(null);
      },
      (cause: unknown) => {
        settled = true;
        if (cancelled) return;
        logger.warn("[DefaultModelsSection] Reading role default models failed", { error: cause });
        setError("Default models could not be loaded.");
      },
    );
    const disposeDeadline = startSettingsLoadDeadline(
      () => settled,
      () => {
        if (cancelled) return;
        logger.warn("[DefaultModelsSection] Reading role default models timed out");
        setError(
          new SettingsLoadTimeoutError("Default models", SETTINGS_FIRST_LOAD_DEADLINE_MS).message,
        );
      },
    );
    return () => {
      cancelled = true;
      disposeDeadline();
    };
  }, [service, refreshKey, retryVersion]);
  return { view, error, setView, retry };
}

/** Optional per-role default models; every role falls back to the chat model when unset. */
export function DefaultModelsSection({
  folderModelsWorkspace,
}: {
  /** The active project for folder models (specs/scoped-models.md). */
  folderModelsWorkspace?: FolderModelsWorkspace;
} = {}) {
  const { modelSelectionService } = useBaseWorkspaceServices();
  const modelSelectionRead = useModelSelectionServiceView(modelSelectionService);
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const roleDefaults = useRoleDefaults(modelSelectionService, modelSelectionView?.revision);
  const [pendingRole, setPendingRole] = useState<ModelRole | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const modelGroups = useMemo(
    () =>
      modelSelectionView
        ? buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, modelSelectionView)
        : [],
    [modelSelectionView],
  );
  const handleChange = useCallback(
    (role: ModelRole, selection: ModelSelection | null) => {
      if (!modelSelectionService) return;
      setPendingRole(role);
      setSaveError(null);
      modelSelectionService
        .setRoleDefault(role, selection)
        .then(roleDefaults.setView, (cause: unknown) => {
          logger.warn("[DefaultModelsSection] Saving a role default model failed", {
            role,
            error: cause,
          });
          setSaveError(cause instanceof Error ? cause.message : "The default model was not saved.");
        })
        .finally(() => setPendingRole(null));
    },
    [modelSelectionService, roleDefaults.setView],
  );
  const error = saveError ?? roleDefaults.error;
  return (
    <section className="space-y-3" data-testid="default-models-section">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Default models</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Background work can run on a different model than the one chosen in the composer. New
          tasks use these choices.
        </p>
      </div>
      {error ? (
        <div className="flex items-center gap-3">
          <p role="alert" className="text-ui-base text-destructive">
            {error}
          </p>
          {!roleDefaults.view && modelSelectionService ? (
            <Button size="sm" variant="outline" onClick={roleDefaults.retry}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      <SettingsGroupCard>
        {roleDefaults.view ? (
          roleDefaults.view.roles.map((entry) => (
            <RoleDefaultRow
              key={entry.role}
              entry={entry}
              modelGroups={modelGroups}
              modelSelectionView={modelSelectionView}
              pending={pendingRole === entry.role}
              onChange={handleChange}
            />
          ))
        ) : (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            {roleDefaults.error ? "Default models are unavailable." : "Loading default models…"}
          </p>
        )}
      </SettingsGroupCard>
      <VisibleModelsSettings modelGroups={modelGroups} />
      <ModelCycleListSettings modelGroups={modelGroups} modelSelectionView={modelSelectionView} />
      <FolderModelsSettings
        workspace={folderModelsWorkspace ?? { isProject: false }}
        modelGroups={modelGroups}
        modelSelectionView={modelSelectionView}
      />
      <PredictiveRoutingSettings />
      <ApprovalReviewerSettings
        {...(folderModelsWorkspace?.isProject && folderModelsWorkspace.workspacePath
          ? {
              workspacePath: folderModelsWorkspace.workspacePath,
              ...(folderModelsWorkspace.workspaceIdentity
                ? { workspaceIdentity: folderModelsWorkspace.workspaceIdentity }
                : {}),
            }
          : {})}
      />
    </section>
  );
}
